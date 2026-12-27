import { Fragment, useState, useEffect, useCallback, useMemo, useRef } from 'react'
import { createPortal } from 'react-dom'
import { useAuth } from '../hooks/useAuth'
import { useTheme } from '../hooks/useTheme'
import { supabase, invocarEdge, fetchAll } from '../lib/supabaseClient'
import { adicionalComplementos } from '../lib/complementos'
import { descontosDoEntregador, descontoDoPedido, ganhoDaCorrida, rotuloDoDesconto, textoDoDesconto, temValorDigitado, rotuloValorEntregador } from '../lib/descontoEntrega'
import { tocarPedidoNovo, prepararSom, somBloqueado } from '../lib/somChamado'
import { moduloAtivo, moduloVisivel } from '../lib/modulos'
import BaixaInsumos from '../components/BaixaInsumos'
import PrecoEditavel from '../components/PrecoEditavel'
import ModalTaxaMotoboy from '../components/ModalTaxaMotoboy'
import { infoRota, textoKm } from '../lib/rotaEntrega'
import { precoPorQuantidade, faixaAplicada, menorFaixa, mapaFaixasCategoria, comFaixaDaCategoria, somaPorCategoria } from '../lib/precoQuantidade'
import { aguardandoHora, rotuloAgendado } from '../lib/agendamento'
import TrocarLoja from '../components/TrocarLoja'
import { imprimirCupom, autoImprimirAtivo, imprimirHtml, montarContaPresencialHtml, imprimirComandaMesaApp, aparelhoMovel } from '../utils/imprimirCupom'
import { rotuloComanda, agruparItensComanda } from '../lib/comanda'
import { acharPorCodigo, combinaCodigo, ouvirBipada } from '../lib/codigoBarras'
import { useChamados } from '../hooks/useChamados'
import { useConfirmar } from '../hooks/useConfirmar'
import { calcularTaxa } from '../lib/taxaServico'
import { fwcFetch, explicaErroFwc } from '../lib/appFwc'
import { marcarPortalNoGestor } from '../lib/portalNoGestor'
import ModalMapaEndereco from '../components/ModalMapaEndereco'
import 'leaflet/dist/leaflet.css'   // mapa da posição do entregador (mig 0245)
import Caixa from './Caixa'
import { useVoltarFecha } from '../hooks/useVoltarFecha'

// "558498180774" -> "(84) 9818-0774"
function foneBonito(p) {
  const d = String(p || '').replace(/\D/g, '')
  const n = d.startsWith('55') ? d.slice(2) : d
  if (n.length < 10) return p || ''
  return `(${n.slice(0, 2)}) ${n.slice(2, -4)}-${n.slice(-4)}`
}

// Aceitar pedidos automaticamente (lido do localStorage pra não pegar estado
// velho dentro do handler de realtime).
function aceitarAutoAtivo() {
  try { return JSON.parse(localStorage.getItem('painelConfig') || '{}').aceitarAuto === true }
  catch { return false }
}
import { FORMAS_PAGAMENTO, formasAtivas, repassePct } from '../lib/constants'
import { partesPagamento, ehDividido, partePaga, aCobrarNaEntrega, trocoALevar, nomeForma, textoPagamento } from '../lib/pagamentoPartes'
import { separarItem } from '../lib/itensPedido'
import { semAcento } from '../lib/texto'
import { exigeCodigoEntrega, novoCodigoEntrega } from '../lib/codigoEntrega'
import { abertaAgora, comoFicaNoDia, carregarExcecoes, hojeBR } from '../lib/feriados'
// Sistema de salão embutido no gestor (Mesas): salão, reservas e config de mesas.
import PresencialSalao from './PresencialSalao'
import PresencialReservas from './PresencialReservas'
import PresencialMesas from './PresencialMesas'
import PresencialHistorico from './PresencialHistorico'
import PresencialCozinha from './PresencialCozinha'
import { corAvatar, inicialDe, horaCurta, horaLista, diaRotulo, agruparBolhas } from '../lib/chatVisual'
import '../components/AtendimentoFWC.css'   // visual de WhatsApp da caixa de Mensagens
import './PainelPedidos.css'
import { recadoDeErro, ehTelefoneRepetido } from '../lib/erroRede'
import { ehAppNativo } from '../lib/appNativo'

const SUPABASE_URL = 'https://ycytrsqdvrviihkqfvno.supabase.co'
const SUPABASE_ANON_KEY = import.meta.env.VITE_SUPABASE_ANON_KEY ?? ''


// ── Constantes ─────────────────────────────────────────────
const TIMER_LIMITE_MS = 7 * 60 * 1000 // 7 minutos

// Limite para concluir automaticamente um pedido que saiu para entrega
// e nunca teve o código de confirmação digitado.
const AUTO_CONCLUIR_ENTREGA_MS = 6 * 60 * 60 * 1000 // 6 horas

// Status que encerram o ciclo — pedido sai do painel
const STATUS_FINALIZADOS = new Set(['entregue', 'cancelado'])

// Pedido com PIX que NUNCA foi pago (venceu o prazo, ou o próprio cliente
// desistiu). Aparece em Cancelados com o aviso "Não pagou o Pix", pra loja
// chamar o cliente e reativar cobrando na entrega (RPC reativar_pix_nao_pago).
// O motivo vem do cron `cancelar-pix-expirados` e da tela do cliente.
const chegouAPagar = (p) => ['pago', 'reembolsado'].includes(p?.pix_status)
  || ['approved', 'refunded'].includes(p?.mp_payment_status)
const ehPixNaoPago = (p) => p?.status === 'cancelado'
  && !chegouAPagar(p)
  && /^(PIX expirado|Cliente desistiu do PIX)/i.test(String(p?.motivo_cancelamento ?? ''))

// O mesmo cliente fez outro pedido depois deste? (pra não entregar dois)
const fimDoTelefone = (t) => String(t ?? '').replace(/\D/g, '').slice(-8)
const jaPediuDeNovo = (p, lista) => {
  const tel = fimDoTelefone(p.cliente_telefone)
  return !!tel && lista.some(o => o.id !== p.id && o.status !== 'cancelado'
    && o.created_at > p.created_at && fimDoTelefone(o.cliente_telefone) === tel)
}

const FORMAS_REATIVAR = [
  ['dinheiro', 'Dinheiro'], ['pix_entrega', 'Pix na entrega'],
  ['debito', 'Débito'], ['credito', 'Crédito'],
]

// Progressão de status por tipo de entrega
const PROXIMO_STATUS = {
  aguardando:   'confirmado',
  confirmado:   'em_preparo',
  em_preparo:   'saiu_entrega', // para retirada: overridden no botão
  saiu_entrega: 'entregue',
}

const LABEL_STATUS = {
  aguardando:   'Aguardando',
  confirmado:   'Preparando',
  em_preparo:   'Preparando',
  pronto:       'Pronto p/ entrega',
  saiu_entrega: 'Saiu p/ entrega',
  entregue:     'Entregue',
  cancelado:    'Cancelado',
}

const BADGE_STATUS_COR = {
  aguardando:   { bg: 'rgba(234,179,8,.18)',  color: '#ca8a04' },
  confirmado:   { bg: 'rgba(59,130,246,.15)', color: '#1d4ed8' },
  em_preparo:   { bg: 'rgba(59,130,246,.15)', color: '#1d4ed8' },
  pronto:       { bg: 'rgba(13,148,136,.15)', color: '#0d9488' },
  saiu_entrega: { bg: 'rgba(124,58,237,.15)', color: '#7c3aed' },
  entregue:     { bg: 'rgba(34,197,94,.15)',  color: '#16a34a' },
  cancelado:    { bg: 'rgba(239,68,68,.15)',  color: '#dc2626' },
}

// ── Utilidades ─────────────────────────────────────────────
// Encomenda é preparada ao longo do dia: ela entra na fila de manhã (08:00),
// não 45 minutos antes da hora que o cliente vem buscar.
function horaDeLiberar(p) {
  if (!p?.encomenda || !p.agendado_para) return p?.agendado_para
  const dia = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Fortaleza', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date(p.agendado_para))
  return `${dia}T08:00:00-03:00`
}

// A hora combinada ainda não chegou? Enquanto isso o pedido agendado NÃO tem
// relógio de aceite: com a loja fechada não tem ninguém pra clicar, e o timer
// cancelava sozinho ("Tempo de aceite esgotado") o pedido que o cliente deixou
// marcado pra mais tarde.
function agendadoAindaVai(pedido) {
  if (!pedido?.agendado_para) return false
  const t = new Date(pedido.agendado_para).getTime()
  return !Number.isNaN(t) && t > Date.now()
}

// De quando começa a contar o tempo de aceite. No agendado é da HORA COMBINADA:
// contar da criação faria o pedido feito de manhã nascer expirado à tarde.
// No PIX é do PAGAMENTO (`aguardando_desde`): contando da criação, quem demorava
// pra pagar chegava na loja com o prazo no fim ou já vencido (Zebu, 30/11/2026).
function inicioDoAceite(pedido) {
  const base = relogioDoPedido(pedido)
  const pago = pedido?.aguardando_desde
  return pago && new Date(pago) > new Date(base) ? pago : base
}

// PIX já pago (ou pagamento online aprovado). Pedido assim NUNCA é cancelado
// pelo relógio: fica na tela até a loja aceitar ou recusar (Zebu, 12/12/2026).
const pagoOnline = (p) => p?.pix_status === 'pago' || p?.mp_payment_status === 'approved'

// Com o aceite automático, o pago é aceito mesmo depois dos 7 min — mas só até
// aqui: pedido mais velho que isso fica esperando alguém decidir.
const ACEITE_AUTO_PAGO_MS = 2 * 60 * 60 * 1000

function AvisoPagoEsperando() {
  return (
    <div style={{ margin: '6px 0', padding: '6px 10px', borderRadius: 8, fontWeight: 700, fontSize: '.82rem', background: 'rgba(34,197,94,.14)', color: '#16a34a' }}>
      ✅ PIX pago — aceite ou recuse o pedido
    </div>
  )
}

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
  return [
    pedido.endereco_rua,
    pedido.endereco_numero,
    pedido.endereco_complemento,
    pedido.endereco_bairro,
    pedido.endereco_cidade,
  ].filter(Boolean).join(', ')
}

function fmt(valor) {
  return Number(valor || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })
}

// AudioContext único — criado na primeira interação do usuário e reutilizado
let _audioCtx = null

function getAudioCtx() {
  if (!_audioCtx) {
    _audioCtx = new (window.AudioContext || window.webkitAudioContext)()
    // Desbloqueia no primeiro gesto (clique, toque, teclado)
    const unlock = () => {
      if (_audioCtx.state === 'suspended') _audioCtx.resume()
    }
    document.addEventListener('click', unlock, { once: false })
    document.addEventListener('keydown', unlock, { once: false })
    document.addEventListener('touchstart', unlock, { once: false })
  }
  return _audioCtx
}

// Pedido novo = a campainha "triririn" (o chamado de atendente é que faz os
// bipes). Mora em lib/somChamado.js junto do outro, pra os dois nunca ficarem
// parecidos.
const tocarSom = tocarPedidoNovo

// O que mudou entre as duas listas, em palavras de balcão.
//
// Mostrar as duas listas lado a lado obrigaria quem atende a conferir item por
// item com o cliente esperando. Aqui sai pronto: "+2 Coca 2L", "−1 Picolé".
// A chave junta produto e sabores — trocar o sabor é sair um e entrar outro,
// e é assim que tem que aparecer.
function diffDeItens(antes, depois) {
  const mapa = (lista) => {
    const m = new Map()
    for (const it of (Array.isArray(lista) ? lista : [])) {
      const comps = (it.complementos ?? []).map(c => `${c.qtd ?? 1}x ${c.nome}`).sort().join(', ')
      const chave = `${it.produto_id ?? it.nome}|${comps}`
      const anterior = m.get(chave)
      m.set(chave, {
        nome: it.nome + (comps ? ` (${comps})` : ''),
        qtd: (anterior?.qtd ?? 0) + (Number(it.quantidade) || 0),
      })
    }
    return m
  }
  const a = mapa(antes), b = mapa(depois)
  const linhas = []
  for (const [k, v] of b) {
    const antesQtd = a.get(k)?.qtd ?? 0
    if (v.qtd > antesQtd) linhas.push({ tipo: 'entrou', qtd: v.qtd - antesQtd, nome: v.nome })
  }
  for (const [k, v] of a) {
    const depoisQtd = b.get(k)?.qtd ?? 0
    if (v.qtd > depoisQtd) linhas.push({ tipo: 'saiu', qtd: v.qtd - depoisQtd, nome: v.nome })
  }
  return linhas
}

// Campainha da ALTERAÇÃO de pedido — de propósito nada parecida com a de
// pedido novo.
//
// Pedido novo é a campainha "triririn". Se a alteração tocasse
// igual, a pessoa aceitaria no automático achando que é venda chegando — e
// alteração não é venda nova: é um pedido que pode já estar na garupa da moto,
// e responder errado manda o cliente esperar um item que ninguém vai fazer.
//
// Aqui é o contrário: duas notas GRAVES, longas, uma subindo na outra. Do outro
// lado do balcão dá pra saber qual é sem olhar a tela.
function tocarSomAlteracao() {
  try {
    const ctx = getAudioCtx()
    if (ctx.state === 'suspended') ctx.resume()
    const notas = [{ hz: 330, em: 0, dur: 0.34 }, { hz: 494, em: 0.30, dur: 0.46 }]
    notas.forEach(({ hz, em, dur }) => {
      const osc = ctx.createOscillator()
      const gain = ctx.createGain()
      osc.type = 'triangle'          // mais macio que o bipe seco do pedido novo
      osc.connect(gain)
      gain.connect(ctx.destination)
      osc.frequency.setValueAtTime(hz, ctx.currentTime + em)
      gain.gain.setValueAtTime(0.30, ctx.currentTime + em)
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + em + dur)
      osc.start(ctx.currentTime + em)
      osc.stop(ctx.currentTime + em + dur)
    })
  } catch {
    // Web Audio não disponível — ignora silenciosamente
  }
}

function getUrgencia(ms) {
  if (ms > 3 * 60 * 1000) return 'ok'
  if (ms > 60 * 1000)     return 'atencao'
  return 'critico'
}

// ── Timer regressivo ────────────────────────────────────────
// Componente isolado: só re-renderiza a si mesmo a cada tick,
// evitando re-render do card inteiro.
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
  const urgencia = getUrgencia(restante)

  return (
    <div className="pp-timer">
      <div className="pp-timer-row">
        <span className={`pp-timer-tempo ${urgencia}`}>
          {formatarTempo(restante)}
        </span>
        <span className="pp-timer-label">para aceitar</span>
      </div>
      <div className="pp-timer-barra-bg">
        <div
          className={`pp-timer-barra ${urgencia}`}
          style={{ width: `${pct}%` }}
        />
      </div>
    </div>
  )
}

// ── Modal de recusa ─────────────────────────────────────────
function ModalRecusa({ pedido, onConfirmar, onFechar }) {
  useVoltarFecha(true, onFechar) // botão voltar do celular fecha esta janela
  const [motivo, setMotivo] = useState('')
  const [enviando, setEnviando] = useState(false)

  async function handleConfirmar() {
    const m = motivo.trim()
    if (!m) return
    setEnviando(true)
    await onConfirmar(pedido.id, m)
    setEnviando(false)
  }

  // Fecha ao pressionar Escape
  useEffect(() => {
    function onKey(e) {
      if (e.key === 'Escape') onFechar()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onFechar])

  return (
    <div className="pp-modal-overlay" onClick={onFechar}>
      <div className="pp-modal" onClick={e => e.stopPropagation()}>
        <div>
          <p className="pp-modal-titulo">
            Recusar pedido #{pedido.numero_pedido ?? pedido.id.slice(-4).toUpperCase()}
          </p>
          <p className="pp-modal-sub">
            Informe o motivo — o cliente sera notificado.
          </p>
        </div>
        {(pedido.pix_status === 'pago' || pedido.mp_payment_status === 'approved') && (
          <div className="pp-modal-pix-aviso">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <circle cx="12" cy="12" r="10"/>
              <line x1="12" y1="8" x2="12" y2="12"/>
              <line x1="12" y1="16" x2="12.01" y2="16"/>
            </svg>
            <span>Este pedido foi pago via PIX. O reembolso sera processado automaticamente pelo Mercado Pago.</span>
          </div>
        )}
        <div className="pp-modal-field">
          <label className="pp-modal-label">Motivo do cancelamento</label>
          <textarea
            className="pp-modal-textarea"
            rows={4}
            value={motivo}
            onChange={e => setMotivo(e.target.value)}
            placeholder="Ex: Item fora de estoque, area nao atendida, loja fechando..."
            autoFocus
          />
        </div>
        <div className="pp-modal-actions">
          <button
            type="button"
            className="pp-modal-btn-secondary"
            onClick={onFechar}
          >
            Voltar
          </button>
          <button
            type="button"
            className="pp-modal-btn-danger"
            disabled={!motivo.trim() || enviando}
            onClick={handleConfirmar}
          >
            {enviando ? 'Recusando...' : 'Recusar pedido'}
          </button>
        </div>
      </div>
    </div>
  )
}

// ── Modal de aceite (tempo de preparo) ──────────────────────
const PRESETS_PREPARO = [10, 15, 20, 30, 45, 60]

function ModalAceitar({ pedido, onConfirmar, onFechar }) {
  useVoltarFecha(true, onFechar) // botão voltar do celular fecha esta janela
  const [min, setMin] = useState(30)
  const [salvando, setSalvando] = useState(false)
  // Horário previsto calculado fora do render (Date.now é impuro em render)
  const [previsao, setPrevisao] = useState('')

  useEffect(() => {
    if (min == null) { setPrevisao(''); return }
    setPrevisao(new Date(Date.now() + min * 60000).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' }))
  }, [min])

  useEffect(() => {
    function onKey(e) { if (e.key === 'Escape') onFechar() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onFechar])

  async function confirmar() {
    setSalvando(true)
    await onConfirmar(pedido.id, min)
    setSalvando(false)
  }

  const isRetirada = (pedido.tipo_entrega || 'entrega') === 'retirada'

  return (
    <div className="pp-modal-overlay" onClick={onFechar}>
      <div className="pp-modal" onClick={e => e.stopPropagation()}>
        <div>
          <p className="pp-modal-titulo">
            Aceitar pedido #{pedido.numero_pedido ?? pedido.id.slice(-4).toUpperCase()}
          </p>
          <p className="pp-modal-sub">
            Em quanto tempo {isRetirada ? 'fica pronto para retirada' : 'fica pronto'}? O cliente acompanha na tela dele.
          </p>
        </div>

        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, margin: '6px 0 14px' }}>
          {PRESETS_PREPARO.map(p => (
            <button
              key={p}
              type="button"
              onClick={() => setMin(p)}
              style={{
                padding: '8px 14px', borderRadius: 10, cursor: 'pointer', fontWeight: 700, fontSize: 14,
                border: `1.5px solid ${min === p ? '#16a34a' : 'var(--border, #2a2a3a)'}`,
                background: min === p ? 'rgba(34,197,94,.14)' : 'transparent',
                color: min === p ? '#16a34a' : 'var(--text)',
              }}
            >
              {p} min
            </button>
          ))}
          <button
            type="button"
            onClick={() => setMin(null)}
            style={{
              padding: '8px 14px', borderRadius: 10, cursor: 'pointer', fontWeight: 700, fontSize: 14,
              border: `1.5px solid ${min === null ? '#7c3aed' : 'var(--border, #2a2a3a)'}`,
              background: min === null ? 'rgba(124,58,237,.14)' : 'transparent',
              color: min === null ? '#a78bfa' : 'var(--text)',
            }}
          >
            Sem estimativa
          </button>
        </div>

        {min !== null && previsao && (
          <p style={{ fontSize: 13, color: 'var(--text-muted)', margin: '0 0 14px' }}>
            Fica pronto por volta de{' '}
            <strong style={{ color: 'var(--text)' }}>{previsao}</strong>
          </p>
        )}

        <div className="pp-modal-actions">
          <button type="button" className="pp-modal-btn-secondary" onClick={onFechar}>Voltar</button>
          <button
            type="button"
            className="pp-modal-btn-danger"
            style={{ background: '#16a34a', borderColor: '#16a34a' }}
            disabled={salvando}
            onClick={confirmar}
          >
            {salvando ? 'Aceitando...' : 'Aceitar pedido'}
          </button>
        </div>
      </div>
    </div>
  )
}

// ── Modal de mensagem ───────────────────────────────────────
const MSGS_RAPIDAS = [
  'Seu pedido está sendo preparado! 🍽️',
  'Seu pedido saiu para entrega! 🛵',
  'Estamos com um pequeno atraso, mas já estamos a caminho! 😊',
  'Problema com seu pedido? Pode nos falar aqui! 😊',
]

function ModalMensagem({ pedido, onEnviar, onFechar }) {
  useVoltarFecha(true, onFechar) // botão voltar do celular fecha esta janela
  const [texto, setTexto] = useState('')
  const [enviando, setEnviando] = useState(false)
  const [erro, setErro] = useState(null)

  useEffect(() => {
    function onKey(e) { if (e.key === 'Escape') onFechar() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onFechar])

  async function handleEnviar() {
    const msg = texto.trim()
    if (!msg) return
    setEnviando(true)
    setErro(null)
    const ok = await onEnviar(pedido, msg)
    setEnviando(false)
    if (ok) onFechar()
    else setErro('Não foi possível enviar. Verifique se o WhatsApp está conectado.')
  }

  return (
    <div className="pp-modal-overlay" onClick={onFechar}>
      <div className="pp-modal" onClick={e => e.stopPropagation()}>
        <p className="pp-modal-titulo">
          Enviar mensagem para {pedido.cliente_nome || pedido.cliente_telefone}
        </p>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 12 }}>
          {MSGS_RAPIDAS.map(m => (
            <button
              key={m}
              type="button"
              onClick={() => setTexto(m)}
              style={{
                fontSize: 12,
                padding: '4px 10px',
                borderRadius: 20,
                border: '1px solid var(--border)',
                background: texto === m ? 'var(--primary)' : 'transparent',
                color: texto === m ? '#fff' : 'var(--text)',
                cursor: 'pointer',
              }}
            >{m}</button>
          ))}
        </div>
        <div className="pp-modal-field">
          <label className="pp-modal-label">Ou escreva uma mensagem</label>
          <textarea
            className="pp-modal-textarea"
            rows={3}
            value={texto}
            onChange={e => setTexto(e.target.value)}
            placeholder="Digite sua mensagem..."
            autoFocus
          />
        </div>
        {erro && <p style={{ fontSize: 12, color: 'var(--danger)', margin: '4px 0' }}>{erro}</p>}
        <div className="pp-modal-actions">
          <button type="button" className="pp-modal-btn-secondary" onClick={onFechar}>Cancelar</button>
          <button
            type="button"
            className="pp-modal-btn-danger"
            style={{ background: '#25d366', borderColor: '#25d366' }}
            disabled={!texto.trim() || enviando}
            onClick={handleEnviar}
          >
            {enviando ? 'Enviando...' : 'Enviar pelo WhatsApp'}
          </button>
        </div>
      </div>
    </div>
  )
}

const ORIGEM_CONFIG = {
  whatsapp: { label: 'WhatsApp', bg: '#25d366', color: '#fff', borda: '#25d366' },
  cardapio:  { label: 'Cardápio', bg: '#3b82f6', color: '#fff', borda: '#3b82f6' },
  app:       { label: 'App',      bg: '#f97316', color: '#fff', borda: '#f97316' },
  balcao:    { label: 'Balcão',   bg: '#0891b2', color: '#fff', borda: '#0891b2' },
  ifood:     { label: 'iFood',    bg: '#ea1d2c', color: '#fff', borda: '#ea1d2c' },
}

// Campo de quantidade digitável (permite digitar 100 em vez de clicar 100x).
// Mantém um texto local para deixar apagar/retypear sem sumir o item.
function QtdInput({ value, onChange }) {
  const [txt, setTxt] = useState(String(value))
  useEffect(() => { setTxt(String(value)) }, [value])
  return (
    <input
      type="text"
      inputMode="numeric"
      value={txt}
      onChange={e => {
        const v = e.target.value.replace(/\D/g, '')
        setTxt(v)
        if (v !== '') onChange(parseInt(v, 10))
      }}
      onFocus={e => e.target.select()}
      onBlur={() => { if (txt === '') setTxt(String(value)) }}
      style={{
        width: 52, height: 30, textAlign: 'center', fontWeight: 700, fontSize: 14,
        borderRadius: 7, border: '1px solid var(--border, #2a2a3a)',
        background: 'var(--bg, #0f0f1a)', color: 'var(--text)',
      }}
    />
  )
}

// Rascunho do cadastro de cliente: sair da tela no meio não pode apagar o que
// já foi digitado. No celular isso acontece à toa — basta abrir o WhatsApp pra
// conferir o telefone do cliente que o app recarrega e a ficha volta em branco.
//
// O rascunho só some quando o cliente é salvo ou quando o vendedor clica em
// Cancelar. Fechar sem querer (clique fora, Esc) preserva.
const draftKeyCliente = (empresaId) => (empresaId ? `pp-cliente-draft-${empresaId}` : null)
function lerDraftCliente(empresaId) {
  const k = draftKeyCliente(empresaId)
  if (!k) return null
  try { return JSON.parse(localStorage.getItem(k) || 'null') } catch { return null }
}
function apagarDraftCliente(empresaId) {
  const k = draftKeyCliente(empresaId)
  if (k) { try { localStorage.removeItem(k) } catch { /* ignore */ } }
}
function clienteTemAlgoDigitado(form) {
  return Object.values(form || {}).some(v => String(v ?? '').trim())
}
// Nome e telefone o vendedor já enxerga na tela da venda: reabrir a ficha por
// causa deles só atrapalharia. O que dói perder é o endereço — é ele que manda
// o cadastro voltar sozinho.
function draftClienteTemEndereco(form) {
  return ['cep', 'endereco', 'numero', 'complemento', 'bairro', 'cidade', 'estado']
    .some(c => String(form?.[c] ?? '').trim())
}

// ── Cadastro rápido de cliente no balcão ──
function ModalNovoCliente({ empresa, initialNome = '', initialTel = '', onFechar, onSalvo }) {
  useVoltarFecha(true, onFechar) // botão voltar do celular fecha esta janela
  // Cadastro de balcão: nome, telefone e endereço, numa tela só.
  //
  // Antes eram duas etapas com a ficha comercial inteira — tipo de cliente,
  // CNPJ, dia de visita, condição de pagamento, limite de crédito, desconto
  // autorizado, pedido mínimo, observações. Isso serve pra carteira de
  // atacado, não pra quem está com o cliente na frente e a fila andando.
  //
  // Os campos tirados NÃO sumiram do banco: todos têm valor padrão na coluna
  // (tipo 'mercadinho', condição 'à vista', ativo true, zeros), então o
  // cadastro sai exatamente igual ao que saía antes — só não é mais perguntado.
  const [form, setForm] = useState(() => {
    const vazio = {
      nome: initialNome, telefone: initialTel, cnpj_cpf: '',
      cep: '', endereco: '', numero: '', complemento: '', bairro: '', cidade: '', estado: '',
    }
    // O rascunho só volta se for do MESMO cliente. Se o vendedor digitou outro
    // nome na venda, reabrir a ficha de antes é pior que começar do zero.
    const d = lerDraftCliente(empresa?.id)
    const inicial = String(initialNome || '').trim().toLowerCase()
    const mesmo = d && (!inicial || String(d.nome ?? '').toLowerCase().startsWith(inicial))
    return mesmo ? { ...vazio, ...d } : vazio
  })
  const [saving, setSaving] = useState(false)
  const [erro, setErro]     = useState(null)
  const [buscandoCep, setBuscandoCep] = useState(false)

  // Ao digitar o CEP completo, puxa endereço/bairro/cidade/UF (ViaCEP).
  async function buscarCep(cepRaw) {
    const cep = (cepRaw || '').replace(/\D/g, '')
    if (cep.length !== 8) return
    setBuscandoCep(true)
    try {
      const res = await fetch(`https://viacep.com.br/ws/${cep}/json/`)
      const d = await res.json()
      if (!d.erro) {
        setForm(p => ({ ...p,
          endereco: d.logradouro || p.endereco,
          bairro: d.bairro || p.bairro,
          cidade: d.localidade || p.cidade,
          estado: d.uf || p.estado,
        }))
      }
    } catch { /* CEP offline — segue manual */ }
    setBuscandoCep(false)
  }

  // Busca de rua pelo NOME (a mesma da tela de venda e do checkout): quem
  // cadastra o cliente raramente sabe o CEP, mas ouve o nome da rua. Digitou 3
  // letras, aparece a lista, escolheu e já vêm bairro, cidade e CEP.
  const [ruaSug, setRuaSug] = useState([])
  const [ruaSugAberta, setRuaSugAberta] = useState(false)
  useEffect(() => {
    const termo = String(form.endereco ?? '').trim()
    const uf = String(empresa?.estado ?? '').trim()
    const cid = String(form.cidade || empresa?.cidade || '').trim()
    if (termo.length < 3 || !uf || cid.length < 3) { setRuaSug([]); return }
    let vivo = true
    const t = setTimeout(async () => {
      try {
        const d = await buscarRuas(uf, cid, termo)
        if (vivo) setRuaSug(d)
      } catch { if (vivo) setRuaSug([]) }
    }, 500)
    return () => { vivo = false; clearTimeout(t) }
  }, [form.endereco, form.cidade, empresa])

  useEffect(() => {
    function onKey(e) { if (e.key === 'Escape') onFechar() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onFechar])

  // Guarda o que já foi digitado a cada tecla.
  useEffect(() => {
    if (!empresa?.id) return
    if (!clienteTemAlgoDigitado(form)) { apagarDraftCliente(empresa.id); return }
    try { localStorage.setItem(draftKeyCliente(empresa.id), JSON.stringify(form)) } catch { /* ignore */ }
  }, [empresa?.id, form])

  function ch(e) {
    const { name, value } = e.target
    setForm(p => ({ ...p, [name]: value }))
  }

  async function salvar(e) {
    e.preventDefault()
    if (!form.nome.trim()) { setErro('Informe o nome do cliente.'); return }
    // CPF/CNPJ (opcional) vai sozinho na nota fiscal das compras deste cliente.
    const doc = String(form.cnpj_cpf ?? '').replace(/\D/g, '')
    if (doc && doc.length !== 11 && doc.length !== 14) { setErro('CPF tem 11 números e CNPJ tem 14. Confira ou deixe em branco.'); return }
    setSaving(true); setErro(null)
    const { data, error } = await supabase
      .from('clientes')
      .insert({ ...form, cnpj_cpf: doc || null, empresa_id: empresa.id })
      .select('id, nome, telefone, endereco, numero, complemento, bairro, cidade')
      .single()
    setSaving(false)
    if (error) { setErro(ehTelefoneRepetido(error) ? 'Já existe um cliente com esse telefone nesta loja. Procure ele na busca em vez de criar outro.' : error.message); return }
    apagarDraftCliente(empresa.id)
    onSalvo(data)
  }

  const inp = {
    width: '100%', padding: '9px 11px', borderRadius: 8,
    border: '1px solid var(--border, #2a2a3a)', background: 'var(--bg, #0f0f1a)',
    color: 'var(--text)', fontSize: 14,
  }
  const lbl = { fontSize: 12, fontWeight: 700, color: 'var(--text-muted)', margin: '0 0 4px', display: 'block' }
  const col = { flex: 1, minWidth: 0 }

  return (
    <div className="pp-modal-overlay" onClick={onFechar} style={{ zIndex: 200 }}>
      <form className="pp-modal pp-cliente" onClick={e => e.stopPropagation()} onSubmit={salvar}>
        <div>
          <p className="pp-modal-titulo" style={{ marginBottom: 4 }}>Novo cliente</p>
          <p style={{ fontSize: 13, color: 'var(--text-muted)', margin: 0 }}>
            Só o nome é obrigatório — o endereço dá pra completar depois.
          </p>
          {clienteTemAlgoDigitado(form) && (
            <p style={{ fontSize: 12, color: '#16a34a', fontWeight: 700, margin: '6px 0 0' }}>
              💾 Rascunho guardado — pode sair e voltar que continua daqui.
            </p>
          )}
        </div>

        {/* Duas colunas no PC (quem cadastra está no caixa, de tela larga) e uma
            só no celular. Ver .pp-cliente em PainelPedidos.css. */}
        <div className="pp-cliente-grid">
          <div className="pp-cliente-col">
            <p className="pp-cliente-secao">Quem é</p>

            <div style={{ marginBottom: 14 }}>
              <label style={lbl}>Nome *</label>
              <input name="nome" value={form.nome} onChange={ch} style={inp} autoFocus
                placeholder="Como chamar o cliente" />
            </div>

            <div>
              <label style={lbl}>Telefone</label>
              <input name="telefone" value={form.telefone} onChange={ch} style={inp}
                inputMode="tel" placeholder="(84) 90000-0000" />
            </div>

            <div style={{ marginTop: 14 }}>
              <label style={lbl}>CPF ou CNPJ (para nota fiscal)</label>
              <input name="cnpj_cpf" value={form.cnpj_cpf ?? ''} onChange={ch} style={inp}
                inputMode="numeric" placeholder="Só se o cliente quiser na nota" />
            </div>
          </div>

          <div className="pp-cliente-col">
            <p className="pp-cliente-secao">Onde entregar</p>

            <div style={{ display: 'flex', gap: 10, marginBottom: 12 }}>
              <div style={{ ...col, flex: '0 0 46%' }}>
                <label style={lbl}>CEP {buscandoCep && <span style={{ color: 'var(--primary)' }}>· buscando...</span>}</label>
                <input name="cep" value={form.cep} onChange={e => { ch(e); buscarCep(e.target.value) }}
                  placeholder="00000-000" inputMode="numeric" style={inp} />
              </div>
              <div style={col}>
                <label style={lbl}>Número</label>
                <input name="numero" value={form.numero} onChange={ch} style={inp} />
              </div>
            </div>

            <div style={{ marginBottom: 12, position: 'relative' }}>
              <label style={lbl}>Endereço</label>
              <input name="endereco" value={form.endereco} style={inp} autoComplete="off"
                onChange={e => { ch(e); setRuaSugAberta(true) }}
                onFocus={() => setRuaSugAberta(true)}
                placeholder="Rua, avenida... (digite o nome e escolha)" />
              {ruaSugAberta && ruaSug.length > 0 && (
                <ListaDeRuas
                  sugestoes={ruaSug}
                  onFechar={() => setRuaSugAberta(false)}
                  onEscolher={r => {
                    const c = String(r.cep ?? '').replace(/\D/g, '')
                    setForm(p => ({ ...p,
                      endereco: r.logradouro || p.endereco,
                      bairro: r.bairro || p.bairro,
                      cidade: r.localidade || p.cidade,
                      estado: p.estado || String(empresa?.estado ?? '').trim(),
                      // Rua do mapa não traz CEP: limpa em vez de deixar o da rua anterior.
                      cep: c.length === 8 ? `${c.slice(0, 5)}-${c.slice(5)}` : '',
                    }))
                    setRuaSug([]); setRuaSugAberta(false)
                  }}
                />
              )}
            </div>

            <div style={{ marginBottom: 12 }}>
              <label style={lbl}>Complemento</label>
              <input name="complemento" value={form.complemento} onChange={ch} style={inp} placeholder="Apto, bloco, referência..." />
            </div>

            <div style={{ display: 'flex', gap: 10 }}>
              <div style={col}>
                <label style={lbl}>Bairro</label>
                <input name="bairro" value={form.bairro} onChange={ch} style={inp} />
              </div>
              <div style={col}>
                <label style={lbl}>Cidade</label>
                <input name="cidade" value={form.cidade} onChange={ch} style={inp} />
              </div>
            </div>

            <p className="pp-cliente-dica">💡 Digite o nome da rua e escolha na lista (ou o CEP) que a gente puxa bairro e cidade.</p>
          </div>
        </div>

        {erro && <p style={{ color: 'var(--danger, #ef4444)', fontSize: 14, margin: 0 }}>{erro}</p>}

        <div className="pp-modal-actions">
          <button type="button" className="pp-modal-btn-secondary"
            onClick={() => { apagarDraftCliente(empresa?.id); onFechar() }}>Cancelar</button>
          <button type="submit" className="pp-modal-btn-danger" style={{ background: '#7c3aed', borderColor: '#7c3aed' }} disabled={saving}>
            {saving ? 'Salvando...' : 'Salvar cliente'}
          </button>
        </div>
      </form>
    </div>
  )
}

// Uma linha por item da sacola, com cada complemento embaixo dele, um por
// linha. Amontoados entre parênteses (era assim), 10 sabores de picolé viravam
// um parágrafo embolado onde nem o cliente nem a cozinha achavam o que era o quê.
// Recado do atendente pra UM item ("sem ovo e sem salada"). Vai junto dos
// complementos, como linha de preço zero: assim sai igual no cupom, na cozinha
// e no painel sem cada um precisar aprender um campo novo.
function comNota(i) {
  const base = Array.isArray(i?.complementos) ? i.complementos : []
  const nota = String(i?.obs ?? '').trim()
  return nota ? [...base, { nome: `📝 ${nota}`, qtd: 1, grupo: 'Observação', preco: 0 }] : base
}

function linhasDaSacola(itens) {
  return (itens ?? []).map(i => {
    const total = (Number(i.preco) * Number(i.qtd)).toFixed(2).replace('.', ',')
    const comps = comNota(i)
      .map(c => `\n   ↳ ${(c.qtd ?? 1) > 1 ? `${c.qtd}x ` : ''}${c.nome}`)
      .join('')
    return `• ${i.nome} x${i.qtd} — R$ ${total}${comps}`
  }).join('\n')
}

// ── Modal de venda no balcão (PDV do gestor) ────────────────
// O vendedor monta o pedido pelo catálogo; ele entra na lista do painel.
// Seletor de complementos ("monte sua quentinha") na venda de balcão.
// `embutido`: em vez de cobrir a tela, o seletor entra DENTRO da coluna da
// sacola. É o que deixa a conversa à vista enquanto se escolhe o sabor —
// coberta, quem atende não conseguia ler o que o cliente tinha pedido e
// escolhia de cabeça.
function ModalComplementos({ produto, onFechar, onConfirmar, iniciais = [], embutido = false, onEnviarLista, enviandoLista = false }) {
  useVoltarFecha(!embutido, onFechar) // botão voltar do celular fecha esta janela (embutido não é janela)
  const grupos = produto.grupos ?? []
  // A escolha é { grupoId: { opcaoId: quantidade } }. No grupo comum a
  // quantidade é sempre 1 e o que vale é estar ou não na lista; no grupo de
  // atacado (modo_quantidade) é ela que diz quantos picolés de cada sabor.
  const [sel, setSel] = useState(() => {
    const chave = n => String(n ?? '').toLowerCase().trim()
    const init = {}
    for (const g of grupos) {
      const m = {}
      for (const o of (g.opcoes ?? [])) {
        // Ao EDITAR, volta com o que já estava escolhido (casando pelo nome).
        const antes = (iniciais ?? []).find(n => chave(n?.nome ?? n) === chave(o.nome))
        if (antes) m[o.id] = Number(antes?.qtd ?? 1) || 1
      }
      init[g.id] = m
    }
    return init
  })

  const escolhidas = g => Object.keys(sel[g.id] ?? {}).length
  const somaQtd = g => Object.values(sel[g.id] ?? {}).reduce((s, q) => s + (Number(q) || 0), 0)

  function toggle(grupo, opcao) {
    setSel(prev => {
      const atual = { ...(prev[grupo.id] ?? {}) }
      if (atual[opcao.id]) delete atual[opcao.id]
      else {
        if (grupo.max === 1) return { ...prev, [grupo.id]: { [opcao.id]: 1 } }   // rádio
        if (Object.keys(atual).length >= grupo.max) return prev                   // limite atingido
        atual[opcao.id] = 1
      }
      return { ...prev, [grupo.id]: atual }
    })
  }

  function setQtd(grupo, opcao, valor) {
    const n = Math.max(0, Math.floor(Number(valor) || 0))
    setSel(prev => {
      const atual = { ...(prev[grupo.id] ?? {}) }
      if (n <= 0) delete atual[opcao.id]
      else atual[opcao.id] = n
      return { ...prev, [grupo.id]: atual }
    })
  }

  const selecoes = grupos.flatMap(g =>
    Object.entries(sel[g.id] ?? {}).map(([oid, q]) => {
      const o = g.opcoes.find(x => String(x.id) === String(oid))
      return {
        grupoId: g.id, grupo: g.nome, opcaoId: oid, nome: o?.nome ?? '',
        preco: Number(o?.preco_adicional ?? 0), qtd: Number(q) || 1,
        // Marca pra comanda/cupom não multiplicar de novo pela quantidade do
        // item: aqui os sabores DIVIDEM o total (itensPedido.js).
        absoluto: !!g.modo_quantidade,
      }
    })
  )

  // Quantas unidades a linha leva. No atacado é a soma dos sabores (10 + 15 +
  // 20 = 45) — é essa quantidade que dá baixa certa no estoque.
  const grupoQtd = grupos.find(g => g.modo_quantidade)
  const qtdItem = grupoQtd ? somaQtd(grupoQtd) : 1
  const adicional = adicionalComplementos(grupos, selecoes)
  // Opção paga entra rateada, pra a linha ter UM preço unitário e o
  // subtotal (qtd × unitário) continuar batendo.
  // No atacado a quantidade da linha é a soma dos sabores (10 uva + 15 limão),
  // e é ela que decide a faixa: 25 picolés entram no "a partir de 10".
  const precoBase = precoDoProduto(produto, qtdItem)
  const faixa = faixaAplicada(produto.faixas_preco, qtdItem)
  const faixa1 = menorFaixa(produto.faixas_preco)
  const adicionalUnit = qtdItem > 0 ? adicional / qtdItem : adicional
  const precoUnit = precoBase + adicionalUnit
  const totalItem = precoUnit * (qtdItem || 1)
  const faltando = grupos.filter(g => g.modo_quantidade
    ? somaQtd(g) < (g.min ?? 0)
    : escolhidas(g) < (g.min ?? 0))
  const podeAdd = faltando.length === 0 && qtdItem > 0

  const corpo = (
      <div onClick={e => e.stopPropagation()} style={{
        width: embutido ? '100%' : 'min(440px, 94vw)',
        maxHeight: embutido ? 'none' : '90vh',
        overflowY: embutido ? 'visible' : 'auto',
        background: 'var(--surface, #16161f)',
        border: embutido ? '1.5px solid #7c3aed' : '1px solid var(--border, #2a2a3a)',
        borderRadius: 14, padding: embutido ? 14 : 20,
      }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 14 }}>
          <div style={{ minWidth: 0 }}>
            <h3 style={{ margin: 0, fontSize: 16, fontWeight: 800, color: 'var(--text)' }}>{produto.nome}</h3>
            {/* A descrição vem junto quando existe — quem atende lê o que vai no
                prato sem ter que abrir o cadastro do produto em outra aba. */}
            {produto.descricao && (
              <p style={{ margin: '3px 0 0', fontSize: 12.5, color: 'var(--text-muted)', lineHeight: 1.4, whiteSpace: 'pre-wrap' }}>{produto.descricao}</p>
            )}
          </div>
          <button type="button" onClick={onFechar} style={{ background: 'none', border: 'none', fontSize: 22, color: 'var(--text-muted)', cursor: 'pointer', lineHeight: 1, flexShrink: 0 }}>×</button>
        </div>

        {grupos.map(grupo => {
          const qtdSel = grupo.modo_quantidade ? somaQtd(grupo) : escolhidas(grupo)
          const obrig = (grupo.min ?? 0) > 0
          const incompleto = qtdSel < (grupo.min ?? 0)
          return (
            <div key={grupo.id} style={{ marginBottom: 16 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, marginBottom: 8, flexWrap: 'wrap' }}>
                <span style={{ fontWeight: 700, fontSize: 14, color: 'var(--text)' }}>{grupo.nome}</span>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  {/* No chat: manda a lista pronta pro cliente escolher. Sem
                      isto, quem atende digitava os sabores um a um na mão. */}
                  {onEnviarLista && (grupo.opcoes ?? []).length > 0 && (
                    <button type="button" onClick={() => onEnviarLista(grupo, produto?.nome)} disabled={enviandoLista}
                      title="Manda esta lista de sabores na conversa do cliente"
                      style={{ fontSize: 11, fontWeight: 700, padding: '3px 9px', borderRadius: 6,
                        border: '1px solid rgba(124,58,237,.55)', background: 'rgba(124,58,237,.12)',
                        color: '#a78bfa', cursor: enviandoLista ? 'wait' : 'pointer', whiteSpace: 'nowrap' }}>
                      {enviandoLista ? 'enviando…' : '📤 Mandar no chat'}
                    </button>
                  )}
                  <span style={{ fontSize: 11, fontWeight: 700, padding: '2px 8px', borderRadius: 6,
                    background: incompleto ? 'rgba(239,68,68,.15)' : 'var(--border,#2a2a3a)',
                    color: incompleto ? '#f87171' : 'var(--text-muted)' }}>
                    {grupo.modo_quantidade
                      ? `${qtdSel} un${obrig ? ` · min ${grupo.min}` : ''}`
                      : `${obrig ? `Obrigatório${grupo.min > 1 ? ` · min ${grupo.min}` : ''}` : 'Opcional'}${grupo.max > 1 ? ` · até ${grupo.max}` : ''}`}
                  </span>
                </div>
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                {grupo.opcoes.map(opcao => {
                  const qtdOpcao = Number(sel[grupo.id]?.[opcao.id] ?? 0)
                  const marcado = qtdOpcao > 0
                  const bloqueado = !grupo.modo_quantidade && !marcado && grupo.max > 1 && qtdSel >= grupo.max

                  // Atacado: − / número / +. O número é campo de digitar porque
                  // ninguém clica 500 vezes no + — desiste antes.
                  if (grupo.modo_quantidade) return (
                    <div key={opcao.id}
                      style={{ display: 'flex', alignItems: 'center', gap: 10, width: '100%',
                        padding: '7px 11px', borderRadius: 9,
                        border: `1.5px solid ${marcado ? '#22c55e' : 'var(--border,#2a2a3a)'}`,
                        background: marcado ? 'rgba(34,197,94,.12)' : 'transparent', color: 'var(--text)' }}>
                      <span style={{ flex: 1, fontSize: 14, minWidth: 0 }}>
                        {opcao.nome}
                        {opcao.descricao && (
                          <span style={{ display: 'block', fontSize: 12, lineHeight: 1.35, color: 'var(--text-muted)', marginTop: 2 }}>{opcao.descricao}</span>
                        )}
                      </span>
                      {Number(opcao.preco_adicional) > 0 && (
                        <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>+{fmt(opcao.preco_adicional)}</span>
                      )}
                      <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
                        <button type="button" aria-label={`Menos ${opcao.nome}`} disabled={qtdOpcao <= 0}
                          onClick={() => setQtd(grupo, opcao, qtdOpcao - 1)}
                          style={{ width: 28, height: 28, borderRadius: 7, cursor: qtdOpcao <= 0 ? 'not-allowed' : 'pointer',
                            border: '1px solid var(--border,#2a2a3a)', background: 'transparent',
                            color: 'var(--text)', fontSize: 16, fontWeight: 800, opacity: qtdOpcao <= 0 ? .4 : 1 }}>−</button>
                        <input type="number" min="0" inputMode="numeric"
                          aria-label={`Quantidade de ${opcao.nome}`}
                          value={qtdOpcao === 0 ? '' : qtdOpcao} placeholder="0"
                          onChange={e => setQtd(grupo, opcao, e.target.value)}
                          onFocus={e => e.target.select()}
                          style={{ width: 58, textAlign: 'center', fontSize: 14, fontWeight: 700,
                            padding: '5px 2px', borderRadius: 7, border: '1px solid var(--border,#2a2a3a)',
                            background: 'var(--bg, transparent)', color: 'var(--text)' }} />
                        <button type="button" aria-label={`Mais ${opcao.nome}`}
                          onClick={() => setQtd(grupo, opcao, qtdOpcao + 1)}
                          style={{ width: 28, height: 28, borderRadius: 7, cursor: 'pointer',
                            border: '1px solid var(--border,#2a2a3a)', background: 'transparent',
                            color: 'var(--text)', fontSize: 16, fontWeight: 800 }}>+</button>
                      </div>
                    </div>
                  )

                  return (
                    <button key={opcao.id} type="button" onClick={() => toggle(grupo, opcao)} disabled={bloqueado}
                      style={{ display: 'flex', alignItems: 'center', gap: 10, width: '100%', textAlign: 'left',
                        padding: '9px 11px', borderRadius: 9, cursor: bloqueado ? 'not-allowed' : 'pointer',
                        border: `1.5px solid ${marcado ? '#22c55e' : 'var(--border,#2a2a3a)'}`,
                        background: marcado ? 'rgba(34,197,94,.12)' : 'transparent',
                        color: 'var(--text)', opacity: bloqueado ? 0.4 : 1 }}>
                      <span style={{ width: 18, height: 18, flexShrink: 0, borderRadius: grupo.max === 1 ? '50%' : 5,
                        border: `2px solid ${marcado ? '#22c55e' : '#64748b'}`, background: marcado ? '#22c55e' : 'transparent',
                        display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#04120a', fontSize: 12, fontWeight: 900 }}>
                        {marcado ? '✓' : ''}
                      </span>
                      <span style={{ flex: 1, fontSize: 14, minWidth: 0, textAlign: 'left' }}>
                        {opcao.nome}
                        {opcao.descricao && (
                          <span style={{ display: 'block', fontSize: 12, lineHeight: 1.35, color: 'var(--text-muted)', marginTop: 2 }}>{opcao.descricao}</span>
                        )}
                      </span>
                      {Number(opcao.preco_adicional) > 0 && (
                        <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>+{fmt(opcao.preco_adicional)}</span>
                      )}
                    </button>
                  )
                })}
              </div>
            </div>
          )
        })}

        {faixa ? (
          <div style={{ fontSize: 12.5, fontWeight: 700, color: '#22c55e', marginBottom: 8 }}>
            Atacado: {faixa.qtd_min}+ un sai a {fmt(faixa.preco)} cada
          </div>
        ) : faixa1 ? (
          <div style={{ fontSize: 12.5, color: 'var(--text-muted)', marginBottom: 8 }}>
            A partir de {faixa1.qtd_min} un sai a {fmt(faixa1.preco)} cada
          </div>
        ) : null}

        <button type="button" disabled={!podeAdd} onClick={() => onConfirmar(produto, selecoes, precoUnit, qtdItem, adicionalUnit)}
          className="btn btn-primary" style={{ width: '100%', opacity: podeAdd ? 1 : 0.5, marginTop: 4 }}>
          {podeAdd
            ? (grupoQtd ? `Adicionar ${qtdItem} un · ${fmt(totalItem)}` : `Adicionar · ${fmt(totalItem)}`)
            : (faltando[0] ? `Escolha: ${faltando[0].nome}` : 'Escolha os obrigatórios')}
        </button>
      </div>
  )

  if (embutido) return corpo
  return (
    <div className="pp-modal-overlay" onClick={onFechar} style={{ zIndex: 200 }}>
      {corpo}
    </div>
  )
}

// Preço do produto pela QUANTIDADE que o cliente leva (atacado/promoção).
//
// A Loja Online já cobrava a faixa ("a partir de 10 sai a R$ 0,65"), o balcão
// não: na CD Bom, 10 picolés de R$ 1,50 fechavam R$ 15,00 em vez de R$ 6,50.
// As duas telas leem as mesmas faixas de `produtos.faixas_preco`.
function precoDoProduto(produto, qtd) {
  const base = Number(produto?.preco_venda || 0)
  const preco = precoPorQuantidade(base, produto?.faixas_preco, qtd, produto?.preco_promocional)
  // O preço especial do cliente já entrou no lugar do preço cheio: a faixa só
  // vale se for MENOR, senão o combinado com ele subiria por causa do atacado.
  return Math.min(preco, base)
}

// Preço da linha do carrinho quando a quantidade muda no +/−: passar de 9 pra
// 10 tem que baixar o valor sozinho, senão o "a partir de 10" vira promessa
// que a loja não cumpre.
//
// Linha sem `precoBase` é de pedido em edição (o preço veio salvo do banco):
// aí vale o que foi cobrado na hora, ninguém remarca venda antiga.
function precoDaLinha(item, qtd) {
  if (item?.precoBase == null) return Number(item?.preco || 0)
  const p = {
    preco_venda: item.precoBase,
    faixas_preco: item.faixas_preco,
    preco_promocional: item.preco_promocional,
  }
  return precoDoProduto(p, qtd) + Number(item.adicionalUnit || 0)
}

// Os campos que a linha do carrinho guarda pra saber recalcular sozinha.
function dadosDePreco(produto, adicionalUnit = 0) {
  return {
    precoBase: Number(produto?.preco_venda || 0),
    faixas_preco: produto?.faixas_preco ?? [],
    preco_promocional: produto?.preco_promocional ?? null,
    adicionalUnit: Number(adicionalUnit) || 0,
    categoria: produto?.categoria ?? null,
  }
}

// Reconstrói o carrinho a partir dos itens de um pedido (ao editar).
function cartFromPedido(p) {
  const c = {}
  ;(p?.itens ?? []).forEach((it, idx) => {
    const comps = Array.isArray(it.complementos) ? it.complementos : []
    const key = comps.length ? `${it.produto_id}::${comps.map(x => x.nome).join(',')}::${idx}` : (it.produto_id || `i${idx}`)
    c[key] = {
      id: key, produto_id: it.produto_id,
      nome: it.nome, preco: Number(it.preco_unitario ?? it.preco ?? 0),
      qtd: Number(it.quantidade ?? it.qtd ?? 1), complementos: comps,
    }
  })
  return c
}

// Cache do catálogo (produtos + complementos) por empresa. Sem isto, cada
// abertura do modal de venda/edição refazia 2 consultas e, num painel movimentado
// (realtime + polling), a lista demorava a aparecer ("Carregando produtos..."
// travado). Carregamos uma vez e reaproveitamos; o painel ainda pré-aquece.
const catalogoCache = {} // { [empresaId]: { produtos, compMap } }

// "Completo" no nome não é enfeite: lá dentro do PainelPedidos existe um
// `carregarCatalogo` (o do painel Catálogo), que não devolve nada e some com
// este aqui por sombreamento. Foi o que quebrou os complementos na conversa —
// `const { compMap } = await carregarCatalogo(...)` estourava em cima de
// `undefined`, o catch engolia e o item entrava na sacola sem perguntar sabor.
async function carregarCatalogoCompleto(empresaId) {
  const [prodRes, vincRes, catRes] = await Promise.all([
    // Paginado: sem isso a Nova venda de um deposito so achava os 1000 primeiros nomes.
    // `ativo`/`disponivel_delivery` vêm junto pro cardápio por categoria mostrar
    // o mesmo que a busca por nome mostra (o RPC filtra os dois): item pausado
    // aparecendo na lista e sumindo na busca é bug na cara de quem atende.
    fetchAll(() => supabase.from('produtos').select('id, nome, preco_venda, preco_promocional, faixas_preco, categoria, ativo, disponivel_delivery, vende_salao, vende_online, codigo_barras, ordem')
      // A ordem do cardapio (produtos.ordem) vem primeiro: quem monta o pedido
      // procura na ordem do papel. Sem ordem definida, volta pro nome.
      .eq('empresa_id', empresaId).is('arquivado_em', null).order('ordem', { ascending: true, nullsFirst: false }).order('nome', { ascending: true }).order('id')),
    supabase.from('produto_complemento_grupos')
      .select('produto_id, ordem, min_override, max_override, complemento_grupos(id, nome, min, max, regra_preco, modo_quantidade, complemento_opcoes(id, nome, preco_adicional, ordem, disponivel)), produtos!inner(empresa_id)')
      .eq('produtos.empresa_id', empresaId).order('ordem'),
    // A ordem das categorias é a MESMA do cardápio da loja. Ordenar por nome
    // aqui deixaria a lista do gestor numa ordem e a do cliente em outra — e
    // quem monta o pedido procura pela ordem que conhece.
    supabase.from('categorias').select('nome, ordem, faixas_preco').eq('empresa_id', empresaId),
  ])
  if (prodRes.error) throw prodRes.error
  const compMap = {}
  for (const v of (vincRes.data ?? [])) {
    const g = v.complemento_grupos
    if (!g) continue
    const opcoes = (g.complemento_opcoes ?? [])
      .filter(o => o.disponivel !== false)
      .sort((a, b) => (a.ordem ?? 0) - (b.ordem ?? 0))
    if (!opcoes.length) continue
    ;(compMap[v.produto_id] = compMap[v.produto_id] || []).push({
      id: g.id, nome: g.nome, min: v.min_override ?? g.min ?? 0, max: v.max_override ?? g.max ?? 1,
      regra_preco: g.regra_preco ?? 'somar', opcoes,
      // Atacado (mig 0200): o cliente diz QUANTO de cada sabor. Sem isso o
      // balcao mostrava radio e a Gaby nao conseguia vender 10 de leite
      // condensado + 15 de limao numa linha so.
      modo_quantidade: g.modo_quantidade === true,
    })
  }
  const ordemCategorias = Object.fromEntries((catRes?.data ?? []).map(c => [c.nome, Number(c.ordem ?? 0)]))
  // Faixa de preço da categoria (mig 0329): o produto carrega ela e a venda soma a
  // quantidade da categoria inteira (ver o efeito no ModalVenda).
  const catsFaixa = mapaFaixasCategoria(catRes?.data)
  const produtosCat = (prodRes.data || []).map(p => comFaixaDaCategoria(p, catsFaixa))
  const catalogo = { produtos: produtosCat, compMap, ordemCategorias, catsFaixa }
  catalogoCache[empresaId] = catalogo
  return catalogo
}

// Distância entre dois pontos (km) — pra calcular taxa de entrega por km.
function haversineKm(lat1, lng1, lat2, lng2) {
  const R = 6371
  const dLat = (lat2 - lat1) * Math.PI / 180
  const dLng = (lng2 - lng1) * Math.PI / 180
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLng / 2) ** 2
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a))
}
// Endereço em texto → coordenadas (OpenStreetMap/Nominatim, mesmo do checkout).
async function geocodificarEndereco(endereco) {
  try {
    const q = encodeURIComponent(`${endereco}, Brasil`)
    const res = await fetch(`https://nominatim.openstreetmap.org/search?q=${q}&format=json&limit=1`, {
      headers: { 'User-Agent': 'CRM-FWC/1.0' },
    })
    const data = await res.json()
    if (data?.[0]) return { lat: parseFloat(data[0].lat), lng: parseFloat(data[0].lon) }
  } catch { /* ignora */ }
  return null
}

// Endereço em campos → coordenada, do jeito mais preciso primeiro (mig 0238).
// Com o CEP dá pra usar a busca ESTRUTURADA do Nominatim, que é bem melhor que
// jogar o endereço inteiro num campo de texto — é a mesma da Loja Online.
async function geocodificarPreciso({ rua, numero, bairro, cidade, estado, cep } = {}) {
  const cepLimpo = String(cep || '').replace(/\D/g, '')
  const pega = async (url) => {
    try {
      const r = await fetch(url, { headers: { 'User-Agent': 'CRM-FWC/1.0' } })
      const d = await r.json()
      if (d?.[0]) return { lat: parseFloat(d[0].lat), lng: parseFloat(d[0].lon) }
    } catch { /* sem rede, sem ponto */ }
    return null
  }
  // RUA + BAIRRO + CIDADE primeiro. "Rua São José" existe em 5 bairros de São
  // Gonçalo do Amarante: com o CEP na frente, um CEP de outro trecho (ou o do
  // cadastro velho) levava o ponto pra OUTRA rua São José e a taxa saía por
  // 2,6 km numa casa a 250 m da loja (Mickey Burguer, 21/10/2026). O bairro
  // escolhe a rua certa; o CEP fica de reserva.
  // Sem o número também vale (o botão "Calcular pela distância" serve pra
  // isso): o mapa devolve a rua, o suficiente pra faixa de km.
  if (bairro && String(bairro).trim() && rua) {
    const comBairro = [rua, numero, bairro, cidade, estado].filter(v => v && String(v).trim()).join(', ')
    const c = await pega(`https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(comBairro + ', Brasil')}&format=json&limit=1`)
    if (c) return c
  }
  if (cepLimpo.length === 8) {
    const params = new URLSearchParams({
      street: [numero, rua].filter(Boolean).join(' '),
      city: cidade || '', state: estado || '', postalcode: cepLimpo,
      country: 'Brazil', format: 'json', limit: '1',
    })
    const c = await pega(`https://nominatim.openstreetmap.org/search?${params}`)
    if (c) return c
  }
  const q = [rua, numero, bairro, cidade, estado].filter(v => v && String(v).trim()).join(', ')
  if (!q) return null
  return pega(`https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(q + ', Brasil')}&format=json&limit=1`)
}

// Mesma chave da Loja Online e do banco (chave_endereco, mig 0160): serve pra
// saber se o pino guardado no cadastro é DESTE endereço. Endereço diferente,
// pino diferente — senão o cliente que mudou de casa recebia no lugar antigo.
function chaveEnderecoJS({ rua, numero, cidade } = {}) {
  const junto = [rua, numero, cidade].map(v => String(v ?? '').trim()).filter(Boolean).join(' ')
  return junto
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().replace(/\s+/g, ' ').trim() || null
}

// Coordenada → endereço escrito (o caminho inverso do buscador de mapa).
async function reverseGeocode(lat, lng) {
  try {
    const r = await fetch(
      `https://nominatim.openstreetmap.org/reverse?lat=${lat}&lon=${lng}&format=json&addressdetails=1`,
      { headers: { 'User-Agent': 'CRM-FWC/1.0' } },
    )
    const d = await r.json()
    const a = d?.address ?? {}
    return {
      rua: a.road ?? a.pedestrian ?? a.footway ?? '',
      // O GPS devolve PONTO, não número de casa. Quando vem, é bônus.
      numero: a.house_number ?? '',
      bairro: a.suburb ?? a.neighbourhood ?? a.city_district ?? '',
      cidade: a.city ?? a.town ?? a.municipality ?? a.village ?? '',
      estado: a['ISO3166-2-lvl4']?.split('-')?.[1] ?? '',
      cep: String(a.postcode ?? '').replace(/\D/g, ''),
    }
  } catch {
    return null
  }
}

// ── Busca de rua pelo nome ───────────────────────────────────────────────────
// O CEP quase ninguém sabe de cabeça; o nome da rua, todo mundo. O cliente
// fala "Rua Prefeita Eliane Barros" no áudio e quem atende escolhe da lista —
// que já traz bairro, cidade e CEP juntos. Endereço digitado de ouvido é o que
// faz o motoboy rodar à toa.
//
// Duas fontes, e as duas fazem falta:
//
// • ViaCEP conhece só rua que tem CEP PRÓPRIO, e só na cidade que a gente
//   perguntar. Bairro novo e cidade pequena costumam ter um CEP único pra tudo
//   — e aí a rua do cliente simplesmente não existe na lista.
// • OpenStreetMap conhece a rua mesmo sem CEP e no estado inteiro, que é o que
//   resolve o cliente da cidade vizinha (a loja em Natal entregando em São
//   Gonçalo é o caso comum, não a exceção).
//
// A busca do ViaCEP é literal: "Rua" na frente atrapalha, então a gente tira o
// tipo do logradouro e, se ainda assim não achar, tenta a maior palavra.
async function buscarRuasViaCep(uf, cidade, termo) {
  const estado = String(uf ?? '').trim()
  const cid = String(cidade ?? '').trim()
  const t = String(termo ?? '').trim()
  if (t.length < 3 || !estado || cid.length < 3) return []
  const buscar = async (q) => {
    if (!q || q.length < 3) return []
    const r = await fetch(`https://viacep.com.br/ws/${estado}/${encodeURIComponent(cid)}/${encodeURIComponent(q)}/json/`)
    const j = await r.json()
    return Array.isArray(j) ? j : []
  }
  const semTipo = t.replace(/^(r|rua|av|avn|avenida|trav|travessa|al|alameda|pc|praca|praça|rod|rodovia|estr|estrada|beco|conj|conjunto|vl|vila)\.?\s+/i, '').trim()
  let d = await buscar(semTipo || t)
  if (!d.length) {
    const maior = semTipo.split(/\s+/).filter(w => w.length >= 4).sort((x, y) => y.length - x.length)[0]
    if (maior) d = await buscar(maior)
  }
  return d.filter(x => x.logradouro)
}

/** Ruas do mapa (OpenStreetMap): pega o que não tem CEP próprio e a cidade vizinha. */
async function buscarRuasNoMapa(uf, termo) {
  const t = String(termo ?? '').trim()
  const estado = String(uf ?? '').trim()
  if (t.length < 4 || !estado) return []
  const q = encodeURIComponent(`${t}, ${estado}, Brasil`)
  const r = await fetch(
    `https://nominatim.openstreetmap.org/search?q=${q}&format=json&limit=6&addressdetails=1&countrycodes=br`,
    { headers: { 'User-Agent': 'CRM-FWC/1.0' } })
  const j = await r.json()
  return (Array.isArray(j) ? j : [])
    .filter(x => x.address?.road)
    .map(x => ({
      logradouro: x.address.road,
      bairro: x.address.suburb ?? x.address.neighbourhood ?? x.address.city_district ?? '',
      localidade: x.address.city ?? x.address.town ?? x.address.municipality ?? '',
      // CEP do mapa NÃO vem: ele é chute. Na Rua Prefeita Eliane Barros o
      // OpenStreetMap devolvia 59106-120, que é a Avenida Bacharel Tomaz
      // Landim, em Igapó, OUTRA cidade. CEP errado no pedido é o entregador
      // indo pro bairro errado — melhor campo vazio que número inventado.
      cep: '',
      lat: x.lat, lon: x.lon,
      doMapa: true,
    }))
}

/**
 * As duas fontes numa lista só, sem repetir rua.
 *
 * A parte que faz a diferença é a terceira busca: o ViaCEP só procura DENTRO
 * de uma cidade, e a gente só sabe perguntar pela cidade da loja. Cliente da
 * cidade vizinha ficava sem CEP à toa — a Rua Prefeita Eliane Barros tem CEP
 * (59296-391), mas em São Gonçalo do Amarante, e a busca perguntava em Natal.
 *
 * Então: o mapa acha a rua e diz a cidade dela; com a cidade na mão, a gente
 * volta ao ViaCEP e pega o CEP de verdade. O CEP vem sozinho, que é o ponto —
 * o cliente não sabe o CEP dele, e quem atende não tem como conferir chute.
 */
/**
 * "av nascimento de castro 81" → { rua: "av nascimento de castro", numero: "81" }
 *
 * O atendente digita do jeito que o cliente fala, com o número no fim. A busca
 * de rua (Correios) é literal: ela procurava "nascimento de castro 81" como se
 * fosse o NOME da rua e não achava nada — a lista vinha com Vila Nascimento,
 * Travessa Nascimento, qualquer coisa menos a avenida certa (Agv, 25/10/2026).
 *
 * Só separa quando o que sobra ainda parece nome de rua: duas palavras ou mais.
 * Senão "Travessa 7" viraria rua "Travessa", número 7.
 */
function separaNumeroDaRua(texto) {
  const t = String(texto ?? '').trim()
  const m = t.match(/^(.*?)[,\s]+(?:n[ºo°.]?\s*)?(\d{1,6}[a-zA-Z]?)$/)
  if (!m) return { rua: t, numero: '' }
  const nome = m[1].trim()
  if (nome.split(/\s+/).filter(Boolean).length < 2 || nome.length < 6) return { rua: t, numero: '' }
  return { rua: nome, numero: m[2] }
}

async function buscarRuas(uf, cidade, termo) {
  const [viacep, mapa] = await Promise.all([
    buscarRuasViaCep(uf, cidade, termo).catch(() => []),
    buscarRuasNoMapa(uf, termo).catch(() => []),
  ])

  const jaPerguntada = normBairro(cidade)
  const outrasCidades = [...new Set(mapa.map(m => m.localidade).filter(Boolean))]
    .filter(c => normBairro(c) !== jaPerguntada)
    .slice(0, 2)
  const vizinhas = (await Promise.all(
    outrasCidades.map(c => buscarRuasViaCep(uf, c, termo).catch(() => [])),
  )).flat()

  // Ordem importa: quem tem CEP de verdade entra primeiro e ganha da versão
  // do mapa, que traz a mesma rua sem CEP.
  const vistas = new Set()
  return [...viacep, ...vizinhas, ...mapa].filter(x => {
    const k = `${normBairro(x.logradouro)}|${normBairro(x.bairro)}`
    if (vistas.has(k)) return false
    vistas.add(k); return true
  }).slice(0, 8)
}

// ── Endereço escrito na conversa ─────────────────────────────────────────────
// "Rua Pedra Branca, 747\nNossa senhora da apresentação" → rua, número e bairro.
// O endereço ficava só na bolha do chat e o "Fechar o pedido" do lado seguia
// vazio: quem atende digitava tudo de novo (CDBom, 15/09/2026). Mesma leitura
// do robô (lerEnderecoEscrito no whatsapp-webhook), só que mais exigente: aqui
// SEM "Rua/Av/Travessa..." na frente não é endereço — "queria 10" não pode
// virar a rua "queria".
const PREFIXO_RUA = /^(rua|r[.]|av|av[.]|avenida|travessa|trav|estrada|rod|rodovia|praca|praça|alameda|al[.]|beco|conj|conjunto|quadra|qd|loteamento|sitio|sítio|vila)[ .]/i

function enderecoDoTexto(txt) {
  const bruto = String(txt ?? '')
    .replace(/^\s*(?:(?:o|meu|segue(?: o)?|esse [ée] o|aqui (?:vai|est[áa]) o)\s+)?(?:endere[çc]o|end\.?)\s*(?:[ée]\s*)?[:\-–]?\s*/i, '')
    .replace(/^\s*(?:entregar|entrega|mora|moro)\s+(?:na|no|em)\s+/i, '')
    .split(/\n+/).map(l => l.trim()).filter(Boolean).join(', ')
    .trim()
  if (bruto.length < 8 || bruto.length > 160 || /https?:\/\//i.test(bruto)) return null
  if (!PREFIXO_RUA.test(bruto)) return null
  const partes = bruto.split(',').map(p => p.trim()).filter(Boolean)
  let rua = partes[0] ?? ''
  let numero = null
  let bairro = partes[1] ?? null
  const comNumero = rua.match(/^(.+?)[ ,]+(?:n[º°o.]?\s*)?(\d{1,5}[a-zA-Z]?)$/i)
  if (comNumero) { rua = comNumero[1].trim(); numero = comNumero[2] }
  if (!numero) {
    // Tudo sem vírgula: "rua pedra branca 747 nossa senhora da apresentação".
    const noMeio = rua.match(/^(.+?)\s+(?:n[º°o.]?\s*)?(\d{1,5}[a-zA-Z]?)\s+(?:[-–]\s*)?(?:bairro\s+)?([^\d]{3,50})$/i)
    if (noMeio) { rua = noMeio[1].trim(); numero = noMeio[2]; bairro = noMeio[3].trim() }
  }
  if (!numero && bairro && /^(?:n[º°o.]?\s*)?\d{1,5}[a-zA-Z]?$/i.test(bairro)) {
    numero = bairro.replace(/^n[º°o.]?\s*/i, '')
    bairro = partes[2] ?? null
  }
  if (!rua || rua.length < 5) return null
  return { rua, numero, bairro: bairro && bairro.length >= 3 && !/\d{3,}/.test(bairro) ? bairro : null }
}

/**
 * Troca o `?t=` dos links da Loja Online pelo telefone desta conversa (sem o
 * 55, com o 9 do celular — o formato que o checkout entende). Conversa sem
 * telefone de verdade: o `t` sai do link, que abre em branco em vez de abrir no
 * cadastro de outra pessoa.
 */
function linkComTelefoneDaConversa(texto, clienteRef) {
  if (!/lojaonline\.fwcinter\.com\/[^\s]*[?&]t=/.test(texto)) return texto
  let d = String(clienteRef ?? '').replace(/[^0-9]/g, '')
  if (d.startsWith('55') && d.length >= 12) d = d.slice(2)
  if (d.length === 10 && /^[6-9]/.test(d.slice(2))) d = `${d.slice(0, 2)}9${d.slice(2)}`
  const valido = d.length === 10 || d.length === 11
  return texto.replace(/(https?:\/\/lojaonline\.fwcinter\.com\/[^\s?]*)\?([^\s]*)/g, (_m, base, qs) => {
    const partes = qs.split('&').filter(p => p && !p.startsWith('t='))
    if (valido) partes.push(`t=${d}`)
    return partes.length ? `${base}?${partes.join('&')}` : base
  })
}

/** A listinha que cai embaixo do campo de rua. */
function ListaDeRuas({ sugestoes, onEscolher, onFechar }) {
  return (
    <>
      <div onClick={onFechar} style={{ position: 'fixed', inset: 0, zIndex: 60 }} />
      <div style={{
        position: 'absolute', zIndex: 61, top: 'calc(100% + 4px)', left: 0, right: 0,
        maxHeight: 220, overflowY: 'auto', padding: 4, borderRadius: 10,
        border: '1px solid var(--border, #2a2a3a)', background: 'var(--surface, #16161f)',
        boxShadow: '0 12px 28px rgba(0,0,0,.35)',
      }}>
        {sugestoes.map(r => (
          <button key={r.place_id ?? `${r.cep}-${r.logradouro}`} type="button" onClick={() => onEscolher(r)}
            style={{
              display: 'block', width: '100%', textAlign: 'left', padding: '8px 10px',
              border: 'none', borderRadius: 7, background: 'none', color: 'var(--text)', cursor: 'pointer',
            }}>
            <span style={{ display: 'block', fontSize: 13.5, fontWeight: 700 }}>{r.logradouro}</span>
            <span style={{ display: 'block', fontSize: 11.5, color: 'var(--text-muted)' }}>
              {[r.bairro, r.localidade].filter(Boolean).join(' · ')}
              {/* Rua que veio do mapa costuma não ter CEP próprio — quem atende
                  precisa saber por que o campo do CEP ficou vazio. */}
              {r.doMapa && <span style={{ color: '#7c3aed' }}> · do mapa</span>}
            </span>
          </button>
        ))}
        {/* Atribuicao exigida pelo Google quando a sugestao dele aparece fora de
            um mapa do Google — e o mesmo "powered by Google" que o iFood mostra. */}
        {sugestoes.some(r => r.doGoogle) && (
          <div style={{ padding: '4px 10px 2px', fontSize: 10.5, color: 'var(--text-muted)', textAlign: 'right' }}>
            powered by Google
          </div>
        )}
      </div>
    </>
  )
}

// ── Taxa de entrega de um endereço ───────────────────────────────────────────
// A mesma conta da Loja Online e do robô, pra que o pedido montado na conversa
// cobre o mesmo frete que o cliente pagaria pelo link: BAIRRO cadastrado manda
// (é o que a loja combinou na mão); sem bairro, mede a distância até a loja.
const ABREV_BAIRRO = {
  sra: 'senhora', sr: 'senhor', sto: 'santo', sta: 'santa',
  n: 'nossa', na: 'nossa', jd: 'jardim', pq: 'parque',
  vl: 'vila', cj: 'conjunto', res: 'residencial', pres: 'presidente',
}
function normBairro(s) {
  return String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(Boolean)
    .map(p => ABREV_BAIRRO[p] ?? p).join(' ')
}
// Acha a linha da tabela de bairros da loja pro bairro que veio no endereço.
//
// Não dá pra exigir nome igualzinho: a loja escreve "Nossa Senhora" e o CEP
// devolve "Nossa Senhora da Apresentação"; escreve "Amarante" e vem "Novo
// Amarante". Com igualdade pura a taxa cadastrada simplesmente não pegava e o
// pedido caía na tabela por quilômetro sem ninguém entender por quê.
//
// A ordem: nome igual > o nome cadastrado aparece dentro do que veio > o que
// veio aparece dentro do nome cadastrado. Nos dois casos de "aparece dentro",
// ganha o nome MAIS ESPECÍFICO — senão "Redinha" roubaria o endereço de
// "Redinha Nova", que tem taxa própria.
//
// Mesmo nome em duas cidades (mig 0411): bairro sem cidade no nome é da cidade
// da LOJA; endereço de outra cidade procura antes "<bairro> de <cidade>" e
// depois a linha da cidade. Mesma régua do checkout e do banco.
const semConectivo = s => normBairro(s).replace(/\b(de|do|da|dos|das)\b/g, ' ').replace(/\s+/g, ' ').trim()
function acharBairroCfg(lista, bairroCliente, cidadeCliente, cidadeLoja) {
  const n = normBairro(bairroCliente)
  if (!Array.isArray(lista)) return null
  const cid = semConectivo(cidadeCliente), cidL = semConectivo(cidadeLoja)
  if (cid.length >= 3 && (!cidL || (!cid.includes(cidL) && !cidL.includes(cid)))) {
    const sc = lista.map(b => ({ cfg: b, nome: semConectivo(b?.bairro ?? '') }))
    const alvo = n ? semConectivo(`${bairroCliente} ${cidadeCliente}`) : null
    const achou = (alvo && sc.find(x => x.nome === alvo)) || sc.find(x => x.nome === cid)
    if (achou) return achou.cfg
  }
  if (!n) return null
  const cfgs = lista
    .map(b => ({ cfg: b, nome: normBairro(b?.bairro ?? '') }))
    .filter(x => x.nome)

  const exato = cfgs.find(x => x.nome === n)
  if (exato) return exato.cfg

  const dentro = cfgs.filter(x => x.nome.length >= 3 && n.includes(x.nome))
    .sort((a, b) => b.nome.length - a.nome.length)[0]
  if (dentro) return dentro.cfg

  const contem = cfgs.filter(x => n.length >= 3 && x.nome.includes(n))
    .sort((a, b) => a.nome.length - b.nome.length)[0]
  return contem ? contem.cfg : null
}

/**
 * Devolve { taxa, texto, bloqueado } pro endereço. `texto` é o que aparece na
 * tela explicando de onde saiu o valor — sem isso o atendente não tem como
 * saber se a taxa é a do bairro, a da distância ou a fixa da loja.
 */
async function taxaDoEndereco(empresa, end) {
  const cfg = acharBairroCfg(empresa?.taxas_entrega_bairro, end.bairro, end.cidade, empresa?.cidade)
  if (cfg && cfg.entrega === false) {
    return { taxa: 0, bloqueado: true, texto: `A loja não entrega no bairro ${cfg.bairro}.` }
  }
  if (cfg) {
    return { taxa: Number(cfg.taxa) || 0, texto: `bairro ${cfg.bairro} · taxa cadastrada` }
  }

  const faixas = Array.isArray(empresa?.taxas_entrega_km) ? empresa.taxas_entrega_km : []
  const linha = [end.rua, end.numero, end.bairro, end.cidade || empresa?.cidade, end.cep].filter(s => s && String(s).trim()).join(', ')
  if (empresa?.latitude && empresa?.longitude && faixas.length && linha) {
    const coords = await geocodificarEndereco(linha)
    if (coords) {
      const km = haversineKm(coords.lat, coords.lng, Number(empresa.latitude), Number(empresa.longitude))
      const ordenadas = [...faixas].sort((a, b) => Number(a.km) - Number(b.km))
      const faixa = ordenadas.find(f => km <= Number(f.km)) ?? ordenadas[ordenadas.length - 1]
      const fora = empresa.raio_entrega_km && km > Number(empresa.raio_entrega_km)
      // A faixa vai escrita junto: sem ela, uma distância de 6,6 km cobrando a
      // faixa "até 7 km" parece erro, e quem atende não tem como conferir.
      return {
        taxa: Number(faixa.taxa) || 0,
        texto: `${km.toFixed(1)} km da loja · faixa até ${faixa.km} km${fora ? ` · ⚠️ fora do raio de ${empresa.raio_entrega_km} km` : ''}`,
      }
    }
  }
  // Sem bairro cadastrado e sem como medir. Se a loja tem taxa fixa, é ela.
  // Se não tem, devolve NULO e avisa — botar R$ 0,00 aqui era entregar de graça
  // sem ninguém perceber, que é o pior jeito de errar.
  const fixa = Number(empresa?.taxa_entrega ?? 0) || 0
  if (fixa > 0) return { taxa: fixa, texto: 'taxa fixa da loja (não deu pra medir a distância)' }
  return {
    taxa: null,
    texto: 'Não achei esse endereço no mapa e a loja não tem taxa fixa — digite a taxa na mão.',
  }
}

// Rascunho da venda de balcão: se o vendedor sai da tela no meio do pedido,
// a gente guarda o que ele já digitou e reabre igualzinho quando ele volta.
const draftKeyFor = (empresaId) => (empresaId ? `pp-venda-draft-${empresaId}` : null)
function lerDraftVenda(empresaId) {
  const k = draftKeyFor(empresaId)
  if (!k) return null
  try { return JSON.parse(localStorage.getItem(k) || 'null') } catch { return null }
}

/**
 * `embutido` = a mesma tela, sem a janela por cima (usada na coluna do chat, no
 * computador). A conversa continua do lado, lendo e respondendo — era isso que
 * a sacola do chat tinha que ser desde o começo: o + Vender aberto ali, não um
 * formulário parecido mas diferente.
 *
 * `prefill` = cliente da conversa (telefone, nome e o endereço que o robô já
 * pegou). Com ele o rascunho é ignorado de propósito: rascunho é da venda de
 * balcão, e trazer o carrinho de outro cliente pra dentro da conversa é como
 * se começa a mandar o pedido errado pra pessoa errada.
 */
function ModalVenda({ empresa, onFechar, onCriado, pedidoEdicao = null, embutido = false, prefill = null, onEnviarCategoria = null, onEnviarLista = null, enviandoLista = false }) {
  useVoltarFecha(!embutido, onFechar) // botão voltar do celular fecha esta janela (embutido não é janela)
  const editando = !!pedidoEdicao
  // Rascunho só vale pra venda nova (não pra edição de pedido existente)
  const draft = (editando || prefill) ? null : lerDraftVenda(empresa?.id)
  const draftKey = (editando || prefill) ? null : draftKeyFor(empresa?.id)
  const [produtos, setProdutos] = useState([])
  const [loading, setLoading]   = useState(true)
  const [busca, setBusca]       = useState('')
  const [avisoBipe, setAvisoBipe] = useState(null) // código bipado que não é de nenhum produto
  const [destaque, setDestaque] = useState(0)   // item marcado pelas setas do teclado
  const listaRef = useRef(null)
  const [cart, setCart]         = useState(() => draft?.cart ?? cartFromPedido(pedidoEdicao))
  const [compMap, setCompMap]   = useState({}) // { [produto_id]: grupos[] }
  const [catsFaixa, setCatsFaixa] = useState(() => new Map()) // faixa por categoria (mig 0329)
  // Cardápio por categoria, igual ao do Salão: as categorias na ordem da loja e,
  // ao tocar numa, os produtos dela. Digitar na busca continua achando em todas.
  const [ordemCats, setOrdemCats] = useState({})
  const [catSel, setCatSel] = useState(null)
  const [produtoComp, setProdutoComp] = useState(null) // produto sendo montado (complementos)
  const [nome, setNome]         = useState(draft?.nome ?? prefill?.nome ?? (pedidoEdicao && pedidoEdicao.cliente_nome !== 'Balcão' ? (pedidoEdicao.cliente_nome ?? '') : ''))
  const [telefone, setTelefone] = useState(draft?.telefone ?? prefill?.telefone ?? (pedidoEdicao && pedidoEdicao.cliente_telefone !== '—' ? (pedidoEdicao.cliente_telefone ?? '') : ''))
  // Abre em ENTREGA. O padrão era Retirada e isso custava venda: a venda saía
  // como balcão, sem endereço e sem taxa, e o pedido nunca aparecia no app do
  // motoqueiro — o pedido 1001 da CD Bom (31/08/2026) ficou parado assim, com o
  // endereço do cliente já preenchido por trás e escondido pela aba errada.
  // Esquecer de marcar Entrega some com o pedido; esquecer de marcar Retirada
  // só faz o sistema pedir o endereço, e aí dá pra corrigir na hora.
  const [tipo, setTipo]         = useState(draft?.tipo ?? pedidoEdicao?.tipo_entrega ?? 'entrega') // 'retirada' (balcão) | 'entrega'
  const [cep, setCep]           = useState(draft?.cep ?? prefill?.cep ?? pedidoEdicao?.endereco_cep ?? '')
  const [buscandoCepVenda, setBuscandoCepVenda] = useState(false)
  const [rua, setRua]           = useState(draft?.rua ?? prefill?.rua ?? (pedidoEdicao && pedidoEdicao.endereco_rua !== 'Retirada na loja' ? (pedidoEdicao.endereco_rua ?? '') : ''))
  const [numero, setNumero]     = useState(draft?.numero ?? prefill?.numero ?? pedidoEdicao?.endereco_numero ?? '')
  const [complemento, setComplemento] = useState(draft?.complemento ?? prefill?.complemento ?? pedidoEdicao?.endereco_complemento ?? '')
  const [bairro, setBairro]     = useState(draft?.bairro ?? prefill?.bairro ?? pedidoEdicao?.endereco_bairro ?? '')
  const [cidade, setCidade]     = useState(draft?.cidade ?? prefill?.cidade ?? (pedidoEdicao?.endereco_cidade && pedidoEdicao.endereco_cidade !== 'Retirada' ? pedidoEdicao.endereco_cidade : ''))
  const [taxa, setTaxa]         = useState(draft?.taxa ?? (pedidoEdicao?.taxa_entrega ? String(pedidoEdicao.taxa_entrega) : ''))
  // Formas ligadas na loja. Se a que veio do rascunho/edição foi desligada
  // depois, cai na primeira ativa — senão o botão sumiria com ela selecionada.
  const formasLoja = formasAtivas(empresa)
  const pagInicial = draft?.pagamento ?? pedidoEdicao?.forma_pagamento ?? 'dinheiro'
  // Pedido pago em duas formas (mig 0274) abre como está; clicar numa forma
  // troca o pedido pra forma única (o banco apaga as partes).
  // `fiado` entra na lista de validos mesmo nao estando em `formasLoja`: ele e
  // so do BALCAO de proposito (a lista da loja e a mesma do cardapio online, e
  // fiado pra quem compra pela internet nao existe).
  //
  // Sem esta linha o rascunho com fiado voltava pra PRIMEIRA forma da loja ao
  // reabrir a tela - na Zebu, 'cartao'. Foi o que aconteceu no pedido #43 de
  // 17/10: a gravacao falhou por outro motivo, ele atualizou a tela, e a venda
  // saiu no CARTAO sem ninguem perceber. Divida nenhuma registrada e o
  // relatorio dizendo que entrou no cartao - pior do que simplesmente falhar.
  const [pagamento, setPagamento] = useState(
    pagInicial === 'dividido' && ehDividido(pedidoEdicao) ? 'dividido'
      : pagInicial === 'fiado' ? 'fiado'
      : pagInicial === 'saldo' ? 'saldo'
      : formasLoja.includes(pagInicial) ? pagInicial : formasLoja[0]
  )
  const [troco, setTroco]       = useState(draft?.troco ?? (pedidoEdicao?.troco_para ? String(pedidoEdicao.troco_para) : ''))
  const [obs, setObs]           = useState(draft?.obs ?? (pedidoEdicao?.observacoes ?? ''))
  const [salvando, setSalvando] = useState(false)
  const [erro, setErro]         = useState(null)
  // Busca de clientes já cadastrados na loja
  const [sugestoes, setSugestoes]       = useState([])
  const [clienteSelId, setClienteSelId] = useState(draft?.clienteSelId ?? pedidoEdicao?.cliente_id ?? null)
  // Saldo pre-pago do cliente (mig 0436): so nas lojas que usam.
  const [saldoSel, setSaldoSel] = useState(null)
  useEffect(() => {
    if (!empresa?.saldo_cliente_ativo || !clienteSelId) { setSaldoSel(null); return }
    let vivo = true
    supabase.rpc('cliente_saldo', { p_cliente_id: clienteSelId })
      .then(({ data }) => { if (vivo) setSaldoSel(data == null ? null : Number(data)) })
    return () => { vivo = false }
  }, [empresa?.saldo_cliente_ativo, clienteSelId])
  const [precoEspMap, setPrecoEspMap] = useState({}) // produto_id → preço especial (parceria) do cliente selecionado
  const [msgCli, setMsgCli]             = useState(null)
  const buscaCliTimer = useRef(null)
  // Abre a ficha completa de cadastro de cliente
  // Ficha de cliente pela metade reabre junto com a venda: sem isso o rascunho
  // ficava guardado e ninguém via, o que dá no mesmo que ter perdido.
  const [cadastroAberto, setCadastroAberto] = useState(
    () => draftClienteTemEndereco(lerDraftCliente(empresa?.id) ?? {})
  )
  // Leitor de print: lê a captura de tela de um pedido de outro canal (iFood,
  // WhatsApp, planilha...) e preenche a venda automaticamente.
  const [lendoPrint, setLendoPrint] = useState(false)
  const [msgPrint, setMsgPrint] = useState(null)
  const [colarPronto, setColarPronto] = useState(false)
  const fileRef = useRef(null)
  const pasteRef = useRef(null)
  // Cálculo automático da taxa de entrega pela distância loja↔cliente
  const [calcTaxa, setCalcTaxa] = useState({ loading: false, msg: null })
  // ── Ponto da entrega (mig 0238) ────────────────────────────────────────────
  // A venda montada aqui não gravava coordenada nenhuma: o motoboy abria o TEXTO
  // do endereço no Google, que, sem confiar no número, larga o pino no meio da
  // rua. Rua certa, casa errada. Agora a venda leva o ponto — e, quando dá, o
  // ponto que o próprio cliente apontou.
  const [coordCliente, setCoordCliente] = useState(
    pedidoEdicao?.endereco_lat != null
      ? { lat: Number(pedidoEdicao.endereco_lat), lng: Number(pedidoEdicao.endereco_lng) }
      : null
  )
  // O que o Google entendeu do endereço, pro atendente conferir ANTES de salvar
  // o ponto: endereço por extenso, nível de precisão e a foto do mapa.
  // Embutido na coluna do chat, as duas metades não cabem lado a lado sem
  // espremer as duas. Então vira UMA DE CADA VEZ, com as abas em cima — do
  // jeito que a sacola antiga já fazia e o lojista já conhecia.
  const [abaEmbutida, setAbaEmbutida] = useState('produtos')
  const [revisaoGoogle, setRevisaoGoogle] = useState(null)
  const [mapaArrastar, setMapaArrastar] = useState(false)
  // Quem acabou de preencher os campos foi a escolha no Google, não o dedo do
  // atendente: a limpeza automática logo abaixo tem que deixar essa passar,
  // senão a conferência aparecia e sumia no mesmo instante.
  const veioDoGoogle = useRef(false)
  // Pino que veio do cliente (cadastro ou link confirmado): o buscador de mapa
  // não sobrescreve o que a pessoa apontou com o dedo.
  const pinDoCliente = useRef(false)
  const [pinSalvo, setPinSalvo] = useState(null)   // { lat, lng, ref } do cadastro
  const [pinLink, setPinLink] = useState(null)     // { url, enviado } do link mandado
  const [pinMsg, setPinMsg]   = useState(null)
  const [pinBusy, setPinBusy] = useState(false)

  useEffect(() => {
    if (!empresa?.id) { setLoading(false); return }
    let ativo = true
    // Cache quente → a lista aparece na hora, sem esperar a rede.
    const cache = catalogoCache[empresa.id]
    if (cache) {
      setProdutos(cache.produtos)
      setCompMap(cache.compMap)
      setCatsFaixa(cache.catsFaixa ?? new Map())
      setOrdemCats(cache.ordemCategorias ?? {})
      setLoading(false)
    }
    // Carrega/atualiza em segundo plano (catálogo pode ter mudado).
    ;(async () => {
      try {
        const catalogo = await carregarCatalogoCompleto(empresa.id)
        if (!ativo) return
        setProdutos(catalogo.produtos)
        setCompMap(catalogo.compMap)
        setCatsFaixa(catalogo.catsFaixa ?? new Map())
        setOrdemCats(catalogo.ordemCategorias ?? {})
      } catch (e) {
        if (ativo && !cache) setErro(`Erro ao carregar produtos: ${String(e?.message ?? e)}`)
      } finally {
        if (ativo) setLoading(false)
      }
    })()
    return () => { ativo = false }
  }, [empresa])

  // Busca os clientes da loja enquanto digita (debounce).
  //
  // Acha pelo NOME ou pelo TELEFONE. Quem está no balcão quase
  // sempre tem o número antes do nome — o cliente dita o telefone, não como
  // ficou cadastrado — e digitar o número não achava nada.
  //
  // A busca do número usa `telefone_digitos` (mig 0212), que é o telefone só
  // com dígitos: os cadastros vieram de todo jeito ((84) 99818-0774, 84 8620-
  // 4148, 84987749958) e procurar na coluna crua acharia um e perderia os
  // outros dois.
  function buscarClientes(q) {
    clearTimeout(buscaCliTimer.current)
    const termo = (q || '').trim()
    if (termo.length < 2) { setSugestoes([]); return }
    const digitos = termo.replace(/\D/g, '')
    // Vírgula, parênteses e aspas separam os filtros na consulta do Supabase:
    // digitar "(84) 99818" quebraria a busca inteira. Somem do pedaço do nome
    // (o do telefone já é só número).
    const nomeBusca = termo.replace(/[(),."\\]/g, ' ').trim()
    // Menos de 3 dígitos não filtra nada de útil — traria meia loja.
    const filtros = []
    if (nomeBusca) filtros.push(`nome.ilike.%${nomeBusca}%`)
    if (digitos.length >= 3) filtros.push(`telefone_digitos.ilike.%${digitos}%`)
    if (!filtros.length) { setSugestoes([]); return }
    buscaCliTimer.current = setTimeout(async () => {
      const { data } = await supabase
        .from('clientes')
        .select('id, nome, telefone, endereco, numero, complemento, bairro, cidade, estado, cep')
        .eq('empresa_id', empresa.id)
        .or(filtros.join(','))
        .order('nome', { ascending: true })
        .limit(8)
      setSugestoes(data || [])
    }, 300)
  }

  function selecionarCliente(c) {
    setNome(c.nome || '')
    setTelefone(c.telefone || '')
    if (c.endereco || c.bairro || c.cidade) {
      setRua(c.endereco || ''); setNumero(c.numero || ''); setComplemento(c.complemento || '')
      setBairro(c.bairro || ''); setCidade(c.cidade || '')
      if (c.cep) setCep(c.cep)
    }
    setClienteSelId(c.id)
    setSugestoes([])
    setMsgCli(null)
  }

  // Preço especial de parceria: quando um cliente é selecionado, carrega os preços
  // combinados dele. Sem cliente (ou sem acordo) → mapa vazio → tudo no preço normal.
  useEffect(() => {
    if (!clienteSelId) { setPrecoEspMap({}); return }
    let vivo = true
    supabase.from('precos_especiais_cliente').select('produto_id, preco').eq('cliente_id', clienteSelId)
      .then(({ data }) => {
        if (!vivo) return
        const m = {}
        for (const r of (data ?? [])) m[r.produto_id] = Number(r.preco)
        setPrecoEspMap(m)
      })
    return () => { vivo = false }
  }, [clienteSelId])

  // Vincula à venda o cliente recém-cadastrado pela ficha completa
  function aoCadastrarCliente(c) {
    selecionarCliente(c)
    setCadastroAberto(false)
    setMsgCli('Cliente cadastrado ✓')
  }

  useEffect(() => {
    function onKey(e) { if (e.key === 'Escape') onFechar() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onFechar])

  // Colar (Ctrl+V) um print da área de transferência → lê direto.
  useEffect(() => {
    if (editando) return
    function onPaste(e) {
      const item = [...(e.clipboardData?.items || [])].find(i => i.type?.startsWith('image/'))
      if (!item) return
      const file = item.getAsFile()
      if (file) { e.preventDefault(); lerPrint(file) }
    }
    window.addEventListener('paste', onPaste)
    return () => window.removeEventListener('paste', onPaste)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editando, produtos])

  // Salva o rascunho da venda enquanto o vendedor mexe (pra não perder se sair).
  useEffect(() => {
    if (editando || !draftKey) return
    const temConteudo = Object.keys(cart).length > 0 || nome.trim() || telefone.trim() || obs.trim()
    if (!temConteudo) { try { localStorage.removeItem(draftKey) } catch { /* ignore */ } return }
    const d = { cart, nome, telefone, tipo, cep, rua, numero, complemento, bairro, cidade, taxa, pagamento, troco, obs, clienteSelId }
    try { localStorage.setItem(draftKey, JSON.stringify(d)) } catch { /* ignore */ }
  }, [editando, draftKey, cart, nome, telefone, tipo, cep, rua, numero, complemento, bairro, cidade, taxa, pagamento, troco, obs, clienteSelId])

  // Limpa o rascunho e fecha (usado ao concluir a venda ou cancelar de propósito)
  function limparDraft() { if (draftKey) { try { localStorage.removeItem(draftKey) } catch { /* ignore */ } } }
  function cancelar() { limparDraft(); onFechar() }

  // CEP → preenche rua/bairro/cidade automaticamente (ViaCEP).
  async function buscarCepVenda(cepRaw) {
    const num = (cepRaw || '').replace(/\D/g, '')
    if (num.length !== 8) return
    setBuscandoCepVenda(true)
    try {
      const res = await fetch(`https://viacep.com.br/ws/${num}/json/`)
      const d = await res.json()
      if (!d.erro) {
        if (d.logradouro) setRua(d.logradouro)
        if (d.bairro) setBairro(d.bairro)
        if (d.localidade) setCidade(d.localidade)
      }
    } catch { /* CEP offline — segue manual */ }
    setBuscandoCepVenda(false)
  }

  // Calcula a taxa de entrega pela distância entre a loja e o endereço do cliente
  // (usa a config de Raio de Entrega da loja: localização + faixas por km).
  async function calcularTaxaPorEndereco() {
    const endStr = [rua, numero, bairro, cidade, cep].filter(s => s && s.trim()).join(', ')
    if (!endStr.trim()) { setCalcTaxa({ loading: false, msg: { tipo: 'erro', txt: 'Preencha o endereço primeiro.' } }); return }
    setCalcTaxa({ loading: true, msg: null })
    try {
      const { data: emp } = await supabase.from('empresas')
        .select('latitude, longitude, taxa_entrega, taxas_entrega_km, raio_entrega_km')
        .eq('id', empresa.id).maybeSingle()
      if (!emp?.latitude || !emp?.longitude) {
        setCalcTaxa({ loading: false, msg: { tipo: 'erro', txt: 'A loja não tem localização configurada. Vá em Configurações → Raio de entrega, ou digite a taxa manual.' } })
        return
      }
      // Ponto que já está na tela (o do cliente, ou o que o buscador achou com
      // o número) vale mais que uma busca nova por texto — e é o mesmo ponto
      // que vai no pedido, então a taxa e o mapa do motoboy contam a mesma
      // história.
      // GOOGLE É O PRINCIPAL AQUI (25/10/2026). Nas outras telas quem digita é o
      // cliente, que confirma o ponto no mapa depois; no balcão quem digita é o
      // atendente, pro endereço de uma casa que ele nunca viu — e é aqui que o
      // mapa grátis mais erra (ele não tem número de casa em bairro novo).
      // Sobra a busca grátis como plano B, pra quando a chave do Google não
      // estiver configurada ou o Google não achar.
      //
      // Custo: cada endereço paga uma vez a cada 30 dias (cache no servidor), e
      // são ~150 vendas de balcão com entrega por mês em TODAS as lojas, contra
      // 10 mil consultas grátis por mês.
      let coords = coordCliente ?? null
      // Rua que o mapa não conhece (bairro novo, loteamento): em vez de não dar
      // taxa nenhuma, mede até o CENTRO DO BAIRRO e avisa que é aproximado. O
      // ponto do pedido continua vazio — o do bairro não serve pra o motoboy.
      let aproximado = false
      let origemAprox = 'bairro'
      let doGoogle = false
      // A lista de ruas vem do cadastro de CEP, que conhece rua que o mapa não
      // tem — e ele também guarda o ponto da rua. Esse ponto é bem melhor que o
      // centro do bairro (a Rua Babaçulândia dá 250 m da loja, o centro 450 m).
      const cepLimpo = cep.replace(/\D/g, '')
      // 1º) GOOGLE. Sem a chave configurada a função responde "sem_chave" e a
      // busca grátis logo abaixo assume, como era antes.
      if (!coords && rua.trim()) {
        try {
          const { data: g } = await supabase.functions.invoke('geocodificar-google', {
            body: { rua, numero, bairro, cidade, estado: empresa?.estado ?? '', mapa: true },
          })
          if (g?.ok && Number.isFinite(g.lat) && Number.isFinite(g.lng)) {
            coords = { lat: g.lat, lng: g.lng }
            // O QUE O GOOGLE ENTENDEU VAI PRA TELA (25/10/2026). O atendente do
            // balcão digita o endereço de uma casa que ele nunca viu — mas ele
            // conhece os bairros pra onde entrega. Vendo o endereço por extenso
            // e a foto do mapa, ele pega o erro grande (rua que existe em três
            // bairros) antes de o motoboy sair.
            setRevisaoGoogle({
              lat: g.lat, lng: g.lng,
              precisao: g.precisao ?? '',
              formatado: g.formatado ?? '',
              mapa: g.mapa ?? null,
            })
            // O ponto do Google serve pra TAXA. Não vira o ponto do pedido: os
            // termos dele limitam o uso fora do mapa do próprio Google, e o ponto
            // do pedido é o que o cliente confirma no nosso mapa.
            doGoogle = true
            // Só a casa exata (ou interpolada entre dois números) vale como ponto
            // de verdade; o resto é aproximado e o aviso fica na tela.
            if (g.precisao !== 'ROOFTOP' && g.precisao !== 'RANGE_INTERPOLATED') { aproximado = true; origemAprox = 'google' }
          }
        } catch { /* sem a função: segue pro CEP */ }
      }
      if (!coords && cepLimpo.length === 8) {
        try {
          const r = await fetch(`https://cep.awesomeapi.com.br/json/${cepLimpo}`)
          const d = await r.json()
          const lat = parseFloat(d?.lat), lng = parseFloat(d?.lng)
          if (Number.isFinite(lat) && Number.isFinite(lng)) { coords = { lat, lng }; aproximado = true; origemAprox = 'cep' }
        } catch { /* cai no centro do bairro */ }
      }
      if (!coords && bairro.trim()) {
        try {
          const r = await fetch(`https://nominatim.openstreetmap.org/search?q=${encodeURIComponent([bairro, cidade, 'Brasil'].filter(Boolean).join(', '))}&format=json&limit=1`,
            { headers: { 'User-Agent': 'CRM-FWC/1.0' } })
          const d = await r.json()
          if (d?.[0]) { coords = { lat: parseFloat(d[0].lat), lng: parseFloat(d[0].lon) }; aproximado = true }
        } catch { /* sem rede: cai no erro de baixo */ }
      }
      if (!coords) { setCalcTaxa({ loading: false, msg: { tipo: 'erro', txt: 'Não achei esse endereço no mapa. Digite a taxa manual.' } }); return }
      if (!coordCliente && !aproximado && !doGoogle) setCoordCliente(coords)
      const dist = haversineKm(coords.lat, coords.lng, Number(emp.latitude), Number(emp.longitude))
      const faixas = Array.isArray(emp.taxas_entrega_km) ? emp.taxas_entrega_km : []
      let valor
      if (faixas.length > 0) {
        const ordenadas = [...faixas].sort((a, b) => a.km - b.km)
        const faixa = ordenadas.find(f => dist <= Number(f.km)) ?? ordenadas[ordenadas.length - 1]
        valor = Number(faixa.taxa) || 0
      } else {
        valor = Number(emp.taxa_entrega || 0)
      }
      setTaxa(String(valor))
      const foraRaio = emp.raio_entrega_km && dist > Number(emp.raio_entrega_km)
      setCalcTaxa({
        loading: false,
        msg: {
          tipo: foraRaio || aproximado ? 'aviso' : 'ok',
          txt: `${dist.toFixed(1)} km → taxa ${fmt(valor)}`
            + (doGoogle && !aproximado ? ' · 📍 achado pelo Google' : '')
            + (aproximado ? (origemAprox === 'google'
              ? ' · ⚠️ aproximado pelo Google (não confirmou o bairro / meio da rua) — confira'
              : origemAprox === 'cep'
                ? ' · ⚠️ aproximado pelo CEP (o mapa não tem esta rua) — confira'
                : ' · ⚠️ aproximado pelo centro do bairro (a rua não está no mapa) — confira') : '')
            + (foraRaio ? ` · ⚠️ fora do raio de ${emp.raio_entrega_km} km` : ''),
        },
      })
    } catch {
      setCalcTaxa({ loading: false, msg: { tipo: 'erro', txt: 'Erro ao calcular. Digite a taxa manual.' } })
    }
  }

  // ── Pino do cadastro: reaproveita o que o cliente já apontou ───────────────
  // Só vale pro MESMO endereço. Mudou de casa, o pino velho não serve.
  useEffect(() => {
    if (!clienteSelId || tipo !== 'entrega') { setPinSalvo(null); return }
    let vivo = true
    supabase.from('clientes')
      .select('endereco_lat, endereco_lng, endereco_pin_manual, endereco_pin_ref')
      .eq('id', clienteSelId).maybeSingle()
      .then(({ data }) => {
        if (!vivo) return
        setPinSalvo(data?.endereco_pin_manual && data.endereco_lat != null
          ? { lat: Number(data.endereco_lat), lng: Number(data.endereco_lng), ref: data.endereco_pin_ref }
          : null)
      })
    return () => { vivo = false }
  }, [clienteSelId, tipo])

  useEffect(() => {
    if (!pinSalvo || tipo !== 'entrega') return
    if (chaveEnderecoJS({ rua, numero, cidade }) !== pinSalvo.ref) return
    pinDoCliente.current = true
    setCoordCliente({ lat: pinSalvo.lat, lng: pinSalvo.lng })
  }, [pinSalvo, rua, numero, cidade, tipo])

  // ── Buscador de mapa: SÓ depois do número ─────────────────────────────────
  // Sem o número o buscador devolve um ponto no meio da rua — e ninguém
  // desconfia, porque o endereço na tela está certinho. Era daí que saía o
  // motoboy rodando atrás da casa errada. Mesma regra da Loja Online.
  useEffect(() => {
    if (tipo !== 'entrega' || pinDoCliente.current) return
    if (!rua.trim() || !numero.trim()) { setCoordCliente(null); return }
    let vivo = true
    const t = setTimeout(async () => {
      const c = await geocodificarPreciso({ rua, numero, bairro, cidade, cep })
      if (vivo && c && !pinDoCliente.current) setCoordCliente(c)
    }, 900)
    return () => { vivo = false; clearTimeout(t) }
  }, [rua, numero, bairro, cidade, cep, tipo])

  // Mexeu no endereço: o "2,6 km → taxa R$ 8,00" de antes era de OUTRO
  // endereço e não pode ficar na tela parecendo o cálculo deste.
  useEffect(() => { setCalcTaxa(c => (c.msg ? { loading: false, msg: null } : c)) }, [rua, numero, bairro, cidade, cep])
  // A conferência do mapa é daquele endereço: mudou o endereço, ela sai da tela
  // junto (senão o atendente confirma um ponto que não é mais o que ele digitou).
  useEffect(() => {
    if (veioDoGoogle.current) { veioDoGoogle.current = false; return }
    setRevisaoGoogle(null)
  }, [rua, numero, bairro, cidade, cep])

  // Endereço mudou de verdade? O pino do cliente era do endereço ANTIGO.
  useEffect(() => {
    if (!pinSalvo) { pinDoCliente.current = false; return }
    if (chaveEnderecoJS({ rua, numero, cidade }) !== pinSalvo.ref) pinDoCliente.current = false
  }, [rua, numero, cidade, pinSalvo])

  // ── Pedir pro cliente confirmar no mapa ───────────────────────────────────
  // Gera o link e manda no WhatsApp dele. O cliente abre, vê o pino já na casa
  // dele (o que o buscador achou) e só ajusta — e o acerto volta pro cadastro
  // na hora. É a única pessoa que sabe onde mora.
  async function pedirConfirmacaoNoMapa() {
    if (!rua.trim()) { setPinMsg({ tipo: 'erro', txt: 'Escreva o endereço antes.' }); return }
    setPinBusy(true); setPinMsg(null)
    try {
      const { data, error } = await supabase.rpc('criar_pin_link', {
        p_telefone: telefone.trim(), p_rua: rua.trim(), p_numero: numero.trim() || null,
        p_bairro: bairro.trim() || null, p_cidade: cidade.trim() || null,
        p_estado: null, p_cep: cep.trim() || null,
        p_lat: coordCliente?.lat ?? null, p_lng: coordCliente?.lng ?? null,
        p_pedido_id: pedidoEdicao?.id ?? null,
      })
      if (error || !data?.ok) {
        setPinMsg({ tipo: 'erro', txt: data?.erro || error?.message || 'Não deu pra gerar o link.' })
        return
      }
      const url = `https://lojaonline.fwcinter.com/local/${data.token}`
      try { await navigator.clipboard.writeText(url) } catch { /* sem clipboard: o link fica na tela */ }

      const tel = telefone.replace(/\D/g, '')
      if (tel.length >= 10) {
        const texto = `Oi! Pra entrega chegar certinho, confirma no mapa o ponto exato da sua casa:

${url}

É só arrastar o pininho e tocar em "É aqui". 🙂`
        const { data: env } = await supabase.functions.invoke('whatsapp-connect', {
          body: { action: 'send_message', phone: tel, text: texto },
        })
        setPinLink({ url, enviado: !!env?.ok })
        setPinMsg(env?.ok
          ? { tipo: 'ok', txt: '✓ Link enviado no WhatsApp do cliente (e copiado aqui).' }
          : { tipo: 'aviso', txt: 'Link copiado — no WhatsApp não foi: ' + (env?.erro || 'WhatsApp da loja desconectado.') })
      } else {
        setPinLink({ url, enviado: false })
        setPinMsg({ tipo: 'aviso', txt: 'Link copiado. Sem telefone na venda, mande você mesmo.' })
      }
    } finally {
      setPinBusy(false)
    }
  }

  function addItem(p) {
    setCart(prev => {
      const qtd = (prev[p.id]?.qtd ?? 0) + 1
      return { ...prev, [p.id]: {
        id: p.id, produto_id: p.id, nome: p.nome, qtd,
        ...dadosDePreco(p), preco: precoDoProduto(p, qtd),
      } }
    })
  }
  // Se o produto tem complementos, abre o seletor; senão adiciona direto.
  function pedirProduto(p) {
    const grupos = compMap[p.id]
    if (grupos?.length) setProdutoComp({ ...p, grupos })
    else addItem(p)
  }
  // Adiciona uma linha com os complementos escolhidos (mesma escolha soma qtd).
  //
  // A assinatura leva a QUANTIDADE de cada opção junto: sem isso "10 uva" e "15
  // uva" cairiam na mesma linha do carrinho e uma apagaria a outra.
  //
  // `qtdItem` vem preenchido no atacado (é a soma dos sabores: 10 + 15 + 20 =
  // 45 picolés) e manda na quantidade da linha — repetir o produto ali somaria
  // 45 em cima de 45. Fora do atacado ele vem 1 e o comportamento é o de
  // sempre: clicar de novo soma mais um.
  function adicionarComComplementos(produto, selecoes, precoUnit, qtdInicial, qtdItem, adicionalUnit = 0) {
    const sig = `${produto.id}::${selecoes.map(s => `${s.opcaoId}x${s.qtd ?? 1}`).sort().join(',')}`
    const atacado = selecoes.some(s => s.absoluto)
    setCart(prev => {
      // Ao editar, preserva a quantidade original; ao adicionar, soma 1.
      const qtd = qtdInicial != null ? qtdInicial
        : atacado ? Number(qtdItem || 1)
        : (prev[sig]?.qtd ?? 0) + 1
      const dados = dadosDePreco(produto, adicionalUnit)
      return { ...prev, [sig]: {
        id: sig, produto_id: produto.id, nome: produto.nome, qtd, obs: prev[sig]?.obs, ...dados,
        // Fora do atacado a linha pode nascer com qtd maior que a da montagem
        // (clicou de novo no mesmo combo): o preço é o da quantidade final.
        preco: precoDaLinha({ ...dados, preco: precoUnit }, qtd),
        complementos: selecoes.map(s => ({
          nome: s.nome, qtd: s.qtd ?? 1, grupo: s.grupo, preco: s.preco, absoluto: !!s.absoluto,
        })),
      } }
    })
    setProdutoComp(null)
  }
  // Faixa da categoria: o preço de cada linha segue a SOMA da categoria no carrinho.
  // Só linhas simples (sem complemento, com precoBase); devolve o mesmo objeto se
  // nada muda, pra não entrar em laço.
  useEffect(() => {
    if (!catsFaixa.size) return
    setCart(prev => {
      const simples = i => i?.precoBase != null && !(i.complementos?.length)
      const somas = somaPorCategoria(Object.values(prev).filter(simples), catsFaixa, i => i.qtd)
      let mudou = false
      const novo = {}
      for (const [k, i] of Object.entries(prev)) {
        if (simples(i) && catsFaixa.has(i.categoria)) {
          const preco = Math.min(
            precoPorQuantidade(i.precoBase, catsFaixa.get(i.categoria), somas.get(i.categoria), i.preco_promocional),
            i.precoBase,
          )
          if (preco !== i.preco) { mudou = true; novo[k] = { ...i, preco, faixas_preco: catsFaixa.get(i.categoria) }; continue }
        }
        novo[k] = i
      }
      return mudou ? novo : prev
    })
  }, [cart, catsFaixa])

  function subItem(id) {
    setCart(prev => {
      const cur = prev[id]
      if (!cur) return prev
      const novo = { ...prev }
      if (cur.qtd <= 1) delete novo[id]
      else novo[id] = { ...cur, qtd: cur.qtd - 1, preco: precoDaLinha(cur, cur.qtd - 1) }
      return novo
    })
  }
  // Recado só pra UMA linha da venda ("sem ovo, sem salada").
  function obsItem(id, texto) {
    setCart(prev => (prev[id] ? { ...prev, [id]: { ...prev[id], obs: texto } } : prev))
  }
  function maisItem(id) {
    setCart(prev => {
      const cur = prev[id]
      if (!cur) return prev
      return { ...prev, [id]: { ...cur, qtd: cur.qtd + 1, preco: precoDaLinha(cur, cur.qtd + 1) } }
    })
  }
  function removeItem(id) {
    setCart(prev => { const novo = { ...prev }; delete novo[id]; return novo })
  }
  function setItemQtd(p, n) {
    const qtd = Math.max(0, Math.floor(Number(n) || 0))
    setCart(prev => {
      const novo = { ...prev }
      if (qtd <= 0) delete novo[p.id]
      else novo[p.id] = { id: p.id, nome: p.nome, qtd, ...dadosDePreco(p), preco: precoDoProduto(p, qtd) }
      return novo
    })
  }

  const itens     = Object.values(cart)
  const subtotal  = itens.reduce((s, i) => s + i.preco * i.qtd, 0)
  const taxaNum   = tipo === 'entrega' ? (parseFloat(String(taxa).replace(',', '.')) || 0) : 0
  const total     = subtotal + taxaNum

  // ── Mandar o pedido pro cliente no WhatsApp ──────────────────
  // O atendimento acontece no WhatsApp e a venda é montada aqui: sem este
  // botão, a pessoa digitava o pedido inteiro DE NOVO na mão pra confirmar com
  // o cliente — e é digitando de novo que troca item e valor.
  //
  // Manda só o resumo pra ele conferir, sem link de pedido: quem fecha a venda
  // é a atendente, aqui. Link levaria o cliente a montar tudo outra vez e o
  // pedido entraria duas vezes.
  const telZap = String(telefone ?? '').replace(/\D/g, '')
  const podeMandarZap = itens.length > 0 && telZap.length >= 10
  const [zapStatus, setZapStatus] = useState(null)   // null | 'enviando' | 'ok' | 'manual'
  const [zapErro, setZapErro] = useState(null)

  // Busca de rua pelo nome (mesma do checkout do cliente). Aqui vale ainda mais:
  // quem digita é a atendente, com o cliente falando no ouvido — e endereço
  // digitado de ouvido é o que faz o motoboy rodar à toa.
  const [ruaSug, setRuaSug] = useState([])
  const [ruaSugAberta, setRuaSugAberta] = useState(false)
  useEffect(() => {
    if (tipo !== 'entrega') { setRuaSug([]); return }
    const termo = String(rua ?? '').trim()
    const uf = String(empresa?.estado ?? '').trim()
    const cid = String(cidade || empresa?.cidade || '').trim()
    if (termo.length < 3) { setRuaSug([]); return }
    let vivo = true
    const t = setTimeout(async () => {
      // O GOOGLE VEM PRIMEIRO (25/10/2026), igual ao iFood: ele entende o
      // endereço do jeito que o cliente fala, com o número junto ("av
      // nascimento de castro 81") e até por nome de lugar ("escola
      // hipócrates"). A busca dos Correios é literal e procurava isso tudo
      // como NOME de rua — por isso trazia "Vila Nascimento" em vez da
      // avenida. Ela fica embaixo, como reserva pra quando o Google não
      // responder (ou a chave não estiver configurada).
      let doGoogle = []
      try {
        const { data: g } = await supabase.functions.invoke('geocodificar-google', {
          body: { acao: 'sugerir', texto: termo, lat: empresa?.latitude, lng: empresa?.longitude },
        })
        if (g?.ok && Array.isArray(g.sugestoes)) {
          doGoogle = g.sugestoes.map(x => ({
            place_id: x.place_id, logradouro: x.titulo, bairro: x.detalhe, localidade: '', cep: '', doGoogle: true,
          }))
        }
      } catch { /* sem a função: segue só com a busca grátis */ }
      let gratis = []
      try {
        if (uf && cid.length >= 3) gratis = await buscarRuas(uf, cid, termo)
      } catch { /* sem rede */ }
      if (vivo) setRuaSug([...doGoogle, ...gratis].slice(0, 10))
    }, 500)
    return () => { vivo = false; clearTimeout(t) }
  }, [rua, cidade, empresa, tipo])

  async function mandarNoZap() {
    if (!podeMandarZap || zapStatus === 'enviando') return
    const primeiro = String(nome ?? '').trim().split(' ')[0]
    const NL = '\n'
    const linhas = itens.map(i => {
      const comps = (i.complementos ?? [])
        .map(c => `${Number(c.qtd ?? 1)} ${String(c.nome ?? '').trim()}`)
        .filter(Boolean).join(', ')
      return `• ${i.qtd}x ${i.nome} — ${fmt(i.preco * i.qtd)}` + (comps ? `${NL}   ${comps}` : '')
    }).join(NL)

    const endereco = tipo === 'entrega' && String(rua ?? '').trim()
      ? [`${rua}${numero ? `, ${numero}` : ''}`, bairro, cidade].filter(Boolean).join(' — ')
      : null

    const msg = [
      `${primeiro ? `Oi ${primeiro}!` : 'Oi!'} 👋 Seu pedido${empresa?.nome ? ` na *${empresa.nome}*` : ''}:`,
      '',
      linhas,
      '',
      taxaNum > 0 ? `Itens: ${fmt(subtotal)}` : null,
      taxaNum > 0 ? `Entrega: ${fmt(taxaNum)}` : null,
      `*Total: ${fmt(total)}*`,
      endereco ? `${NL}📍 Entrega em: ${endereco}` : (tipo === 'retirada' ? `${NL}🏬 Retirada na loja` : null),
      '',
      'Confere pra mim que eu já mando preparar? 😊',
    ].filter(l => l !== null).join(NL)

    const numero55 = telZap.startsWith('55') ? telZap : `55${telZap}`

    // Sai pelo WhatsApp DA LOJA (Cloud ou Evolution, o mesmo caminho do botão de
    // mensagem do pedido): a atendente não sai da tela e o cliente recebe do
    // número que ele conhece. Abrir o wa.me troca de app, pede "abrir aplicação"
    // e às vezes manda pelo WhatsApp pessoal de quem está no caixa.
    setZapStatus('enviando')
    setZapErro(null)
    try {
      const { data: { session } } = await supabase.auth.getSession()
      const res = await fetch(`${SUPABASE_URL}/functions/v1/whatsapp-connect`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${session?.access_token ?? SUPABASE_ANON_KEY}`,
        },
        body: JSON.stringify({ action: 'send_message', phone: numero55, text: msg }),
      })
      const d = await res.json().catch(() => ({}))
      if (d?.ok) { setZapStatus('ok'); return }
      setZapErro(d?.erro || null)
    } catch { /* rede caiu — cai no plano B */ }

    // Loja sem WhatsApp conectado (ou envio recusado): abre o app com a
    // mensagem escrita, que é melhor do que deixar a atendente sem saída.
    setZapStatus('manual')
    window.open(`https://wa.me/${numero55}?text=${encodeURIComponent(msg)}`, '_blank', 'noopener')
  }

  // Aplica o preço especial do cliente (se houver) antes de mostrar/adicionar — só afeta este cliente.
  // Produto desligado (ativo = false) não aparece pra vender: é o jeito de
  // esconder do balcão sem mexer no iFood quando a categoria é "pausa só aqui".
  // Cada produto escolhe se vende no salão/balcão (mig 0384): quem lança aqui é a equipe.
  const produtosComPreco = produtos
    .filter(p => p.ativo !== false && p.vende_salao !== false)
    .map(p => (precoEspMap[p.id] != null ? { ...p, preco_venda: precoEspMap[p.id] } : p))
  // Busca ignorando acento: quem digita rápido escreve "camarao", e o produto
  // está cadastrado como "Camarão".
  const buscaNorm = semAcento(busca)
  // A busca acha pelo nome OU pelo código de barras: bipar com o cursor no
  // campo filtra pro produto do número, e o Enter do leitor já o adiciona.
  // Sem busca: só os produtos da categoria aberta (e nenhum se nenhuma foi
  // aberta — aí a tela mostra as categorias).
  const catDoProduto = p => String(p.categoria ?? '').trim() || 'Sem categoria'
  const filtrados = buscaNorm
    ? produtosComPreco.filter(p => semAcento(p.nome).includes(buscaNorm) || combinaCodigo(p, busca))
    : catSel ? produtosComPreco.filter(p => catDoProduto(p) === catSel) : []
  const categoriasVenda = (() => {
    const qtd = new Map()
    for (const p of produtosComPreco) qtd.set(catDoProduto(p), (qtd.get(catDoProduto(p)) ?? 0) + 1)
    const pos = c => (c === 'Sem categoria' ? Number.MAX_SAFE_INTEGER : (ordemCats?.[c] ?? Number.MAX_SAFE_INTEGER - 1))
    return [...qtd.entries()]
      .sort((a, b) => (pos(a[0]) - pos(b[0])) || a[0].localeCompare(b[0], 'pt-BR'))
  })()

  // ── Teclado na busca ────────────────────────────────────────────────────
  // Digita, desce com a seta e confirma no Enter, sem tirar a mão do teclado
  // nem mirar o mouse num botão pequeno. Produto com complemento abre a
  // montagem no Enter, igual ao clique.
  useEffect(() => { setDestaque(0) }, [busca])

  function teclaBusca(e) {
    if (!filtrados.length) return
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      setDestaque(d => {
        const proximo = e.key === 'ArrowDown' ? d + 1 : d - 1
        const i = Math.max(0, Math.min(filtrados.length - 1, proximo))
        // Rola só o necessário pra linha marcada ficar visível.
        const el = listaRef.current?.children?.[i]
        if (el?.scrollIntoView) el.scrollIntoView({ block: 'nearest' })
        return i
      })
    } else if (e.key === 'Enter') {
      e.preventDefault()
      // Bipada: o leitor digitou o código e mandou Enter. O código manda mais
      // que a linha marcada — ele aponta pra UM produto só.
      const bipado = acharPorCodigo(produtosComPreco, busca)
      if (bipado) { pedirProduto(bipado); setBusca(''); return }
      const p = filtrados[destaque]
      if (p) pedirProduto(p)
    }
  }

  // BIPAR SEM O CURSOR NO CAMPO.
  //
  // Na prática o atendente clica em qualquer lugar da tela e bipa. Sem isto os
  // números iam pro nada e ele achava que o leitor estava quebrado.
  //
  // O ouvinte entra UMA vez (a lista de produtos muda a cada tecla digitada, e
  // religar a cada mudança perderia a bipada no meio). Ele chama sempre a versão
  // mais nova da função, guardada na ref.
  const aoBipar = useRef(() => {})
  aoBipar.current = (codigo) => {
    const p = acharPorCodigo(produtosComPreco, codigo)
    if (p) { setAvisoBipe(null); pedirProduto(p); return }
    // Código que não é de ninguém: dizer QUAL foi, senão a loja não sabe o que
    // cadastrar.
    setAvisoBipe(codigo)
  }
  useEffect(() => ouvirBipada(codigo => aoBipar.current(codigo)), [])

  // Trava contra clique duplo: `salvando` é estado e só vale no próximo render;
  // dois toques seguidos (ou Enter + clique) entravam os dois e gravavam o
  // pedido duas vezes (Zebu, 19/12: dois fiados de R$ 60 com 0,2 s de diferença).
  const concluindoRef = useRef(false)
  async function concluir() {
    if (concluindoRef.current) return
    if (itens.length === 0) { setErro('Adicione pelo menos um item.'); return }
    if (tipo === 'entrega' && !rua.trim()) { setErro('Informe o endereço da entrega — ou marque Balcão / Retirada se o cliente leva daqui.'); return }
    concluindoRef.current = true
    try {
      await concluirInterno()
    } finally {
      concluindoRef.current = false
    }
  }
  async function concluirInterno() {
    setSalvando(true); setErro(null)

    // Vincula o cliente: usa o selecionado ou cadastra/atualiza pelo telefone.
    let clienteId = clienteSelId
    if (!clienteId && telefone.trim()) {
      try {
        const { data: cid } = await supabase.rpc('upsert_cliente_loja', {
          p_empresa_id: empresa.id, p_nome: nome.trim() || 'Cliente', p_telefone: telefone.trim(),
          p_email: '', p_cep: cep.trim(), p_endereco: rua.trim(), p_numero: numero.trim(),
          p_complemento: complemento.trim(), p_bairro: bairro.trim(), p_cidade: cidade.trim(), p_estado: '',
        })
        clienteId = cid ?? null
      } catch { /* não bloqueia a venda */ }
    }

    // Fiado sem dono e divida que ninguem cobra. O Salao ja barra assim; aqui
    // tambem, e DEPOIS do upsert pelo telefone - quem digitou o telefone acabou
    // de ganhar cadastro e ja serve de dono.
    if (pagamento === 'fiado' && !clienteId) {
      setSalvando(false)
      setErro('Fiado precisa de cliente: escolha um cadastrado, ou informe nome e telefone.')
      return
    }

    const payload = {
      empresa_id: empresa.id,
      cliente_id: clienteId,
      cliente_nome: nome.trim() || 'Balcão',
      // Telefone é opcional no balcão (cliente do self-service pode não dar).
      // A coluna exige valor, então usamos um traço quando vier vazio.
      cliente_telefone: telefone.trim() || '—',
      tipo_entrega: tipo,
      origem: 'balcao',
      status: 'confirmado', // já aceito — o vendedor está criando o pedido
      itens: itens.map(i => ({
        produto_id: i.produto_id ?? i.id, nome: i.nome, quantidade: i.qtd,
        preco_unitario: i.preco, subtotal: i.preco * i.qtd,
        complementos: comNota(i),
      })),
      subtotal,
      taxa_entrega: taxaNum,
      total,
      forma_pagamento: pagamento,
      troco_para: pagamento === 'dinheiro' && troco
        ? Math.round(parseFloat(troco.replace(',', '.')) * 100) / 100
        : null,
      observacoes: obs.trim() || null,
    }
    // Dividido: as partes ficam no banco (ele acerta a parte da entrega se o
    // total mudou); o troco é o da parte em dinheiro, que já está lá.
    if (pagamento === 'dividido') delete payload.troco_para
    if (tipo === 'entrega') {
      payload.endereco_rua = rua.trim()
      payload.endereco_numero = numero.trim()
      payload.endereco_complemento = complemento.trim() || null
      payload.endereco_bairro = bairro.trim()
      payload.endereco_cidade = cidade.trim()
      payload.endereco_cep = cep.trim() || null
      // O ponto vai junto: é ele que o app do entregador abre (sem ele, o
      // Google chuta pelo texto e larga o motoboy no meio da rua).
      payload.endereco_lat = coordCliente?.lat ?? null
      payload.endereco_lng = coordCliente?.lng ?? null
    }
    let error
    let novoPedido = null
    if (editando) {
      // Edição: não mexe em origem/status; atualiza os dados do pedido.
      const upd = { ...payload }
      delete upd.empresa_id; delete upd.origem; delete upd.status
      if (tipo !== 'entrega') {
        upd.endereco_rua = 'Retirada na loja'; upd.endereco_numero = null; upd.endereco_complemento = null
        upd.endereco_bairro = null; upd.endereco_cidade = 'Retirada'
      }
      ;({ error } = await supabase.from('pedidos_delivery').update(upd).eq('id', pedidoEdicao.id))
    } else {
      // `.select()`: o id do pedido e necessario pra amarrar a divida do fiado
      // nele (ver abaixo).
      const r = await supabase.from('pedidos_delivery').insert(payload).select('id, numero_pedido').single()
      error = r.error
      novoPedido = r.data ?? null
    }
    setSalvando(false)
    if (error) { setErro(error.message); return }

    // FIADO: a venda do balcao fica em `pedidos_delivery`, mas a cobranca do
    // fiado le `vendas` - sao tabelas diferentes e nada liga uma na outra. Sem
    // esta linha o vendedor marca fiado, a tela diz que deu certo e a divida
    // nao aparece em lugar nenhum pra cobrar.
    //
    // `pedido_id` (mig 0327) e o que impede o dia de contar o mesmo dinheiro
    // duas vezes: o Dashboard soma as duas tabelas, entao ele ignora a venda
    // que nasceu de um pedido. Quem soma DIVIDA continua contando, que e o
    // ponto desta linha existir.
    // Vale pra pedido NOVO e pra pedido EDITADO. Antes era so `!editando`: quem
    // trocava a forma de um pedido que ja existia pra fiado via a tela dizer que
    // deu certo e a divida nao ia pra lugar nenhum — o mesmo buraco que o
    // paragrafo acima descreve, so que pela porta da edicao. E o caminho que a
    // loja usa quando o cliente pede pelo cardapio e combina a conta na entrega.
    const idDoPedido = editando ? pedidoEdicao?.id : novoPedido?.id
    const numDoPedido = editando ? pedidoEdicao?.numero_pedido : novoPedido?.numero_pedido
    if (idDoPedido) {
      // Ja existe divida amarrada neste pedido? Edicao salva duas vezes nao
      // pode cobrar duas vezes do freguês.
      const { data: dividaAtual } = await supabase.from('vendas')
        .select('id').eq('pedido_id', idDoPedido).maybeSingle()

      if (pagamento === 'fiado' && !dividaAtual) {
        const { error: errFiado } = await supabase.from('vendas').insert({
          empresa_id: empresa.id,
          cliente_id: clienteId,
          forma_pagamento: 'fiado',
          status: 'entregue',
          total,
          pedido_id: idDoPedido,
          observacoes: 'Balcao - Pedido #' + (numDoPedido ?? ''),
        })
        // O pedido JA foi gravado e a mercadoria vai sair. Se a divida falhar,
        // nao da pra deixar passar calado: quem esta no balcao precisa saber
        // agora, com o cliente na frente.
        if (errFiado) {
          setErro('O pedido foi salvo, mas a DIVIDA do fiado nao foi registrada: '
            + errFiado.message + '. Anote e avise o dono.')
          return
        }
      } else if (pagamento === 'fiado' && dividaAtual) {
        // Continua fiado, mas o total pode ter mudado na edicao.
        await supabase.from('vendas').update({ total, cliente_id: clienteId })
          .eq('id', dividaAtual.id)
      } else if (pagamento !== 'fiado' && dividaAtual) {
        // Deixou de ser fiado: o freguês pagou de outro jeito, entao a divida
        // sai. Sem isto ele continuaria devendo um pedido que ja foi quitado.
        const { error: errTira } = await supabase.from('vendas').delete().eq('id', dividaAtual.id)
        if (errTira) {
          setErro('O pedido foi salvo, mas a divida ANTIGA do fiado continua lancada: '
            + errTira.message + '. Avise o dono.')
          return
        }
      }
    }
    limparDraft()
    onCriado()
    onFechar()
  }

  // Lê o print/PDF escolhido → chama a IA → preenche os campos da venda.
  async function lerPrint(file) {
    if (!file) return
    const ehImagem = file.type?.startsWith('image/')
    const ehPdf = file.type === 'application/pdf' || /\.pdf$/i.test(file.name || '')
    if (!ehImagem && !ehPdf) { setMsgPrint({ tipo: 'erro', txt: 'Selecione uma imagem (print) ou um PDF.' }); return }
    setLendoPrint(true); setMsgPrint(null); setErro(null)
    try {
      // arquivo → base64 puro (sem o prefixo data:...)
      const base64 = await new Promise((res, rej) => {
        const r = new FileReader()
        r.onload = () => res(String(r.result).split(',')[1] || '')
        r.onerror = rej
        r.readAsDataURL(file)
      })
      const { data, error } = await supabase.functions.invoke('ler-print-pedido', {
        body: {
          imageBase64: base64,
          mimetype: file.type || (ehPdf ? 'application/pdf' : 'image/png'),
          produtos: produtos.map(p => ({
            id: p.id, nome: p.nome, preco: Number(p.preco_venda || 0),
            // Adicionais/complementos do produto (achatados) pra IA casar os extras do print.
            comps: (compMap[p.id] || []).flatMap(g => g.opcoes.map(o => ({ nome: o.nome, preco: Number(o.preco_adicional || 0) }))),
          })),
        },
      })
      if (error) throw new Error(error.message)
      if (!data?.ok) throw new Error(data?.error || 'Não consegui ler o print.')
      const d = data.dados || {}

      // Itens → carrinho (soma sobre o que já estiver). Com complementos, cada
      // combinação de adicionais vira uma linha própria (mesma lógica do "monte").
      let addidos = 0
      if (Array.isArray(d.itens) && d.itens.length) {
        setCart(prev => {
          const novo = { ...prev }
          for (const it of d.itens) {
            const p = produtos.find(x => x.id === it.produto_id)
            if (!p) continue
            const comps = Array.isArray(it.complementos) ? it.complementos : []
            const adicUnit = comps.reduce((s, c) => s + Number(c.preco || 0), 0)
            const sig = comps.length ? `${p.id}::${comps.map(c => c.nome).sort().join(',')}` : p.id
            const q = (novo[sig]?.qtd ?? 0) + Math.max(1, Number(it.quantidade) || 1)
            const dados = dadosDePreco(p, adicUnit)
            novo[sig] = {
              id: sig, produto_id: p.id, nome: p.nome, qtd: q, ...dados,
              preco: precoDaLinha(dados, q),
              complementos: comps.map(c => ({ nome: c.nome, qtd: 1 })),
            }
            addidos++
          }
          return novo
        })
      }

      // Cliente
      if (d.cliente_nome) { setNome(d.cliente_nome); setClienteSelId(null) }
      if (d.telefone) setTelefone(d.telefone)
      // Tipo + endereço
      if (d.tipo === 'entrega') {
        setTipo('entrega')
        const e = d.endereco || {}
        if (e.rua) setRua(e.rua)
        if (e.numero) setNumero(String(e.numero))
        if (e.complemento) setComplemento(String(e.complemento))
        if (e.bairro) setBairro(e.bairro)
        if (e.cidade) setCidade(e.cidade)
        if (e.cep) setCep(String(e.cep))
        if (d.taxa_entrega != null) setTaxa(String(d.taxa_entrega))
      } else if (d.tipo === 'retirada') {
        setTipo('retirada')
      }
      // Pagamento / troco
      if (d.pagamento) setPagamento(d.pagamento)
      if (d.troco_para != null) setTroco(String(d.troco_para))
      // Observações + itens que a IA não achou no catálogo
      const partes = []
      if (d.observacoes) partes.push(String(d.observacoes))
      if (Array.isArray(d.nao_encontrados) && d.nao_encontrados.length) {
        partes.push('⚠️ Não achei no catálogo: ' + d.nao_encontrados.join(', '))
      }
      if (partes.length) setObs(prev => [prev, ...partes].filter(Boolean).join(' · '))

      const faltou = Array.isArray(d.nao_encontrados) ? d.nao_encontrados.length : 0
      setMsgPrint({
        tipo: faltou ? 'aviso' : 'ok',
        txt: `Preenchido: ${addidos} ${addidos === 1 ? 'item' : 'itens'}` +
          (faltou ? ` · ${faltou} não achei no catálogo (veja Observações)` : '') +
          '. Confira antes de concluir.',
      })
    } catch (e) {
      setMsgPrint({ tipo: 'erro', txt: 'Erro ao ler o print: ' + String(e?.message ?? e) })
    } finally {
      setLendoPrint(false)
      if (fileRef.current) fileRef.current.value = ''
    }
  }

  const inputSt = {
    width: '100%', padding: '9px 11px', borderRadius: 8,
    border: '1px solid var(--border, #2a2a3a)', background: 'var(--bg, #0f0f1a)',
    color: 'var(--text)', fontSize: 14,
  }
  const tipoBtn = (val, lbl) => ({
    flex: 1, padding: '8px 0', borderRadius: 8, cursor: 'pointer', fontWeight: 700, fontSize: 13,
    border: `1.5px solid ${tipo === val ? '#7c3aed' : 'var(--border, #2a2a3a)'}`,
    background: tipo === val ? 'rgba(124,58,237,.15)' : 'transparent',
    color: tipo === val ? '#a78bfa' : 'var(--text)',
  })
  const pagBtn = (val, lbl) => ({
    flex: 1, padding: '8px 0', borderRadius: 8, cursor: 'pointer', fontWeight: 700, fontSize: 13,
    border: `1.5px solid ${pagamento === val ? '#16a34a' : 'var(--border, #2a2a3a)'}`,
    background: pagamento === val ? 'rgba(34,197,94,.12)' : 'transparent',
    color: pagamento === val ? '#16a34a' : 'var(--text)',
  })

  // Embutido: sem a janela por cima e sem o fundo escuro — quem está do lado é
  // a conversa, e ela tem que continuar visível e clicável.
  //
  // ISTO AQUI JÁ FOI UM COMPONENTE (<Moldura>) DECLARADO DENTRO DO RENDER, e
  // custou caro: a cada tecla digitada o React via um componente NOVO, jogava
  // a árvore inteira fora e montava outra. Na prática, o campo da rua perdia o
  // foco a cada letra — digitava "r", tinha que clicar de novo pra digitar "u".
  // Componente novo a cada render remonta tudo; por isso aqui é só a classe que
  // muda, no mesmo elemento.
  const classeFora = embutido ? 'pp-venda-fora' : 'pp-modal-overlay'
  const classeDentro = embutido ? 'pp-venda pp-venda-embutida' : 'pp-modal pp-venda'

  return (
    <>
    <div className={classeFora} onClick={embutido ? undefined : onFechar}>
      <div className={classeDentro} onClick={e => e.stopPropagation()}>
        {/* No celular a janela vira tela cheia e este topo fica fixo: o ✕ está sempre à
            mão (antes, pra sair, era preciso rolar tudo até o Cancelar lá embaixo). */}
        <div className="pp-venda-topo">
          <p className="pp-modal-titulo">{editando ? `Editar pedido #${pedidoEdicao.numero_pedido ?? ''}` : 'Nova venda (balcão)'}</p>
          {!embutido && (
            <button type="button" className="pp-venda-x" aria-label="Fechar" onClick={editando ? onFechar : cancelar}>✕</button>
          )}
        </div>

        {/* Duas colunas na tela grande, uma só no celular (ver PainelPedidos.css).
            À esquerda o que o vendedor fica repetindo — buscar produto e conferir
            o carrinho; à direita o que ele preenche uma vez por venda. Numa tela
            larga a coluna única deixava a lista de produtos com 5 linhas visíveis
            e metade da tela vazia. */}
        {embutido && (
          <div style={{ display: 'flex', gap: 6, marginBottom: 12 }}>
            {[
              { id: 'produtos', rot: '🛒 Produtos', extra: itens.length ? `${itens.length} ${itens.length === 1 ? 'item' : 'itens'}` : '' },
              { id: 'fechar', rot: '📋 Fechar', extra: total > 0 ? fmt(total) : '' },
            ].map(t => {
              const ativa = abaEmbutida === t.id
              return (
                <button key={t.id} type="button" onClick={() => setAbaEmbutida(t.id)}
                  style={{
                    flex: 1, padding: '9px 8px', borderRadius: 9, cursor: 'pointer',
                    fontSize: 13, fontWeight: 800, lineHeight: 1.25,
                    border: `1.5px solid ${ativa ? '#7c3aed' : 'var(--border, #2a2a3a)'}`,
                    background: ativa ? 'rgba(124,58,237,.18)' : 'transparent',
                    color: ativa ? '#a78bfa' : 'var(--text-muted)',
                  }}>
                  {t.rot}{t.extra ? ` · ${t.extra}` : ''}
                </button>
              )
            })}
          </div>
        )}
        <div className={embutido ? 'pp-venda-grid pp-venda-grid-uma' : 'pp-venda-grid'}>
        {/* Só o `display` muda: desmontar a outra metade apagaria o que já foi
            digitado (endereço, troco) a cada ida e volta. */}
        <div className="pp-venda-col" style={embutido && abaEmbutida !== 'produtos' ? { display: 'none' } : undefined}>

        {/* Leitor de print — pra loja que recebe pedido por outro canal (iFood,
            WhatsApp...): tira o print de lá e a IA preenche a venda.
            A caixa é uma "zona de colar": clica nela e aperta Ctrl+V. */}
        {!editando && (
          <div style={{ marginBottom: 12 }}>
            <input
              ref={fileRef}
              type="file"
              accept="image/*,application/pdf,.pdf"
              style={{ display: 'none' }}
              onChange={e => lerPrint(e.target.files?.[0])}
            />
            <div
              ref={pasteRef}
              tabIndex={0}
              /* O Ctrl+V é tratado pelo listener global (useEffect). NÃO colocar
                 onPaste aqui também — senão o print é lido 2x e a sacola duplica. */
              onFocus={() => setColarPronto(true)}
              onBlur={() => setColarPronto(false)}
              onClick={() => {
                // Celular não tem Ctrl+V: toque abre direto a galeria/arquivos.
                if (window.matchMedia?.('(pointer: coarse)').matches && !lendoPrint) fileRef.current?.click()
                else pasteRef.current?.focus()
              }}
              style={{
                padding: '12px', borderRadius: 10, cursor: lendoPrint ? 'wait' : 'text', outline: 'none',
                border: `2px ${colarPronto ? 'solid' : 'dashed'} #7c3aed`,
                background: colarPronto ? 'rgba(124,58,237,.18)' : 'rgba(124,58,237,.08)',
                textAlign: 'center', transition: 'all .15s',
              }}
            >
              <div style={{ color: '#a78bfa', fontWeight: 700, fontSize: 13.5 }}>
                {lendoPrint
                  ? '⏳ Lendo o pedido...'
                  : colarPronto
                    ? '📋 Agora aperte Ctrl+V pra colar o print'
                    : <>📷 Ler print ou PDF do pedido<span className="pp-venda-so-pc"> — clique aqui e aperte Ctrl+V</span></>}
              </div>
              <div className="pp-venda-so-pc" style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 3 }}>
                Recebeu por iFood/WhatsApp? Cole o print (Ctrl+V) ou anexe um PDF — a IA preenche tudo.
              </div>
              <button
                type="button"
                className="pp-venda-so-pc"
                onClick={e => { e.stopPropagation(); fileRef.current?.click() }}
                disabled={lendoPrint || loading}
                style={{
                  marginTop: 8, padding: '5px 12px', borderRadius: 8, cursor: 'pointer',
                  border: '1px solid var(--border,#2a2a3a)', background: 'transparent',
                  color: 'var(--text-muted)', fontWeight: 600, fontSize: 12,
                }}
              >
                ou escolher imagem/PDF do computador
              </button>
            </div>
            {msgPrint && (
              <div style={{
                marginTop: 8, fontSize: 12.5, fontWeight: 600, padding: '7px 10px', borderRadius: 8,
                background: msgPrint.tipo === 'erro' ? 'rgba(239,68,68,.12)' : msgPrint.tipo === 'aviso' ? 'rgba(234,179,8,.12)' : 'rgba(34,197,94,.12)',
                color: msgPrint.tipo === 'erro' ? '#ef4444' : msgPrint.tipo === 'aviso' ? '#eab308' : '#16a34a',
              }}>
                {msgPrint.txt}
              </div>
            )}
          </div>
        )}

        {/* Produtos */}
        <input
          type="search" value={busca} onChange={e => setBusca(e.target.value)}
          onKeyDown={teclaBusca}
          placeholder="Buscar produto ou bipar o código..." style={{ ...inputSt, marginBottom: 8 }}
        />
        {/* Bipou um código que não está em produto nenhum: mostra o número pra
            loja saber o que cadastrar, em vez de só não acontecer nada. */}
        {avisoBipe && (
          <div style={{ marginBottom: 8, fontSize: 12.5, fontWeight: 700, padding: '7px 10px', borderRadius: 8,
            background: 'rgba(234,179,8,.12)', color: '#eab308', display: 'flex', alignItems: 'center', gap: 8 }}>
            <span style={{ flex: 1 }}>
              Bipei <b>{avisoBipe}</b> e nenhum produto tem esse código. Cadastre em Produtos → Código de barras.
            </span>
            <button type="button" onClick={() => setAvisoBipe(null)}
              style={{ border: 'none', background: 'transparent', color: 'inherit', cursor: 'pointer', fontWeight: 800 }}>×</button>
          </div>
        )}
        {/* Categoria aberta: voltar pras categorias sem apagar nada do carrinho. */}
        {catSel && !buscaNorm && (
          <button type="button" onClick={() => setCatSel(null)}
            style={{ marginBottom: 8, padding: '7px 12px', borderRadius: 8, cursor: 'pointer', fontWeight: 700, fontSize: 13,
              border: '1.5px solid #7c3aed', background: 'rgba(124,58,237,.12)', color: '#a78bfa', width: '100%', textAlign: 'left' }}>
            ← Categorias · <span style={{ color: 'var(--text)' }}>{catSel}</span>
          </button>
        )}
        {/* Na sacola do chat: manda a categoria inteira (com preço) na conversa
            do cliente — "que picolé vocês têm?" — sem digitar item por item. */}
        {catSel && !buscaNorm && onEnviarCategoria && filtrados.length > 0 && (
          <button type="button" disabled={enviandoLista}
            onClick={() => onEnviarCategoria(catSel, filtrados.map(p => ({ nome: p.nome, preco: p.preco_venda, faixas_preco: p.faixas_preco })))}
            style={{ marginBottom: 8, padding: '8px 12px', borderRadius: 8, cursor: enviandoLista ? 'wait' : 'pointer', fontWeight: 700, fontSize: 13,
              border: '1px solid rgba(124,58,237,.55)', background: 'rgba(124,58,237,.12)', color: '#a78bfa', width: '100%', textAlign: 'left' }}>
            {enviandoLista ? 'enviando…' : `📤 Mandar os ${filtrados.length} no chat`}
          </button>
        )}
        <div ref={listaRef} className="pp-venda-lista" style={{ overflowY: 'auto', flexShrink: 0, border: '1px solid var(--border, #2a2a3a)', borderRadius: 10, padding: 6, marginBottom: 14 }}>
          {loading ? (
            <div style={{ textAlign: 'center', color: 'var(--text-muted)', padding: 16, fontSize: 13 }}>Carregando produtos...</div>
          ) : !buscaNorm && !catSel ? (
            categoriasVenda.length === 0 ? (
              <div style={{ textAlign: 'center', color: 'var(--text-muted)', padding: 16, fontSize: 13 }}>Nenhum produto cadastrado.</div>
            ) : (
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(150px, 1fr))', gap: 8, padding: 4 }}>
                {categoriasVenda.map(([nomeCat, n]) => (
                  <button key={nomeCat} type="button" onClick={() => setCatSel(nomeCat)}
                    style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 2, textAlign: 'left', cursor: 'pointer',
                      padding: '12px 12px', borderRadius: 10, border: '1px solid var(--border,#2a2a3a)',
                      background: 'var(--surface, transparent)', color: 'var(--text)' }}>
                    <span style={{ fontSize: 14, fontWeight: 800, lineHeight: 1.25 }}>{nomeCat}</span>
                    <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>{n} {n === 1 ? 'item' : 'itens'}</span>
                  </button>
                ))}
              </div>
            )
          ) : filtrados.length === 0 ? (
            <div style={{ textAlign: 'center', color: 'var(--text-muted)', padding: 16, fontSize: 13 }}>
              {produtos.length === 0 ? 'Nenhum produto cadastrado.' : `Nenhum produto com “${busca}”. (${produtos.length} produtos no catálogo)`}
            </div>
          ) : filtrados.map((p, idx) => {
            const qtd = cart[p.id]?.qtd ?? 0
            const faixa1 = menorFaixa(p.faixas_preco)
            const marcado = idx === destaque && !!buscaNorm
            return (
              <div key={p.id} className="pp-venda-linha"
                style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, padding: '7px 6px', borderRadius: 8,
                  background: marcado ? 'rgba(124,58,237,.18)' : 'transparent',
                  boxShadow: marcado ? 'inset 0 0 0 1.5px #7c3aed' : 'none' }}>
                <div style={{ minWidth: 0 }}>
                  <div className="pp-venda-nome" style={{ fontSize: 13.5, fontWeight: 600, color: 'var(--text)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{p.nome}</div>
                  <div className="pp-venda-sub" style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                    {fmt(p.preco_venda)}
                    {/* O degrau do atacado na própria lista: o caixa vê que
                        existe preço melhor antes de bater a quantidade. */}
                    {faixa1 ? <span style={{ color: '#22c55e', fontWeight: 700 }}> · {faixa1.qtd_min}+ {fmt(faixa1.preco)}</span> : null}
                    {compMap[p.id]?.length ? <span style={{ color: '#7c3aed', fontWeight: 700 }}> · monte</span> : null}
                  </div>
                </div>
                {qtd > 0 ? (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                    <button type="button" onClick={() => subItem(p.id)} style={{ width: 30, height: 30, borderRadius: 7, border: '1px solid var(--border,#2a2a3a)', background: 'transparent', color: 'var(--text)', cursor: 'pointer', fontWeight: 800, fontSize: 16 }}>−</button>
                    <QtdInput value={qtd} onChange={n => setItemQtd(p, n)} />
                    <button type="button" onClick={() => addItem(p)} style={{ width: 30, height: 30, borderRadius: 7, border: 'none', background: '#7c3aed', color: '#fff', cursor: 'pointer', fontWeight: 800, fontSize: 16 }}>+</button>
                  </div>
                ) : (
                  <button type="button" onClick={() => pedirProduto(p)} style={{ flexShrink: 0, padding: '6px 14px', borderRadius: 8, border: 'none', background: '#7c3aed', color: '#fff', fontWeight: 700, fontSize: 13, cursor: 'pointer' }}>{compMap[p.id]?.length ? 'Escolher' : 'Adicionar'}</button>
                )}
              </div>
            )
          })}
        </div>

        </div>{/* fim da coluna da esquerda */}
        <div className="pp-venda-col" style={embutido && abaEmbutida !== 'fechar' ? { display: 'none' } : undefined}>

        {/* Itens da venda — é a lista que o caixa confere em voz alta com o
            cliente. Ficava espremida embaixo da busca, em letra de 13px; agora
            mora do lado do total, que é o outro número que os dois olham. */}
        <div className="pp-venda-itens">
          <div className="pp-venda-itens-cab">
            <span>Itens da venda</span>
            {itens.length > 0 && <span>{itens.reduce((n, i) => n + i.qtd, 0)} un</span>}
          </div>

          {itens.length === 0 ? (
            <div className="pp-venda-itens-vazio">
              Nenhum item ainda — busque o produto ao lado.
            </div>
          ) : (
            <div className="pp-venda-itens-lista">
              {itens.map(i => {
                const temComp = Array.isArray(i.complementos) && i.complementos.length > 0
                const btnQtd = { width: 28, height: 28, borderRadius: 7, border: '1px solid var(--border,#2a2a3a)', background: 'transparent', color: 'var(--text)', cursor: 'pointer', fontWeight: 800, fontSize: 16, lineHeight: 1, flexShrink: 0 }
                return (
                  <div key={i.id} className="pp-venda-item">
                    <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
                      <button type="button" onClick={() => subItem(i.id)} title="Diminuir" style={btnQtd}>−</button>
                      <span className="pp-venda-item-qtd">{i.qtd}</span>
                      <button type="button" onClick={() => maisItem(i.id)} title="Aumentar" style={btnQtd}>+</button>
                    </div>

                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div className="pp-venda-item-nome">{i.nome}</div>
                      {/* Unitário ao lado do total: sem ele o caixa não confere
                          o preço de cabeça quando a quantidade é alta. */}
                      <div className="pp-venda-item-unit">
                        {fmt(i.preco)} cada
                        {temComp && i.complementos.map((c, j) => (
                          <span key={j}> · {Number(c.qtd ?? 1)}× {c.nome}</span>
                        ))}
                      </div>
                      <input value={i.obs ?? ''} onChange={e => obsItem(i.id, e.target.value)}
                        placeholder="📝 Observação (ex: sem ovo, sem salada)"
                        style={{ width: '100%', marginTop: 4, padding: '6px 8px', fontSize: 12.5, boxSizing: 'border-box',
                          borderRadius: 7, border: '1px solid var(--border,#2a2a3a)', background: 'var(--bg, transparent)', color: 'var(--text)' }} />
                    </div>

                    <span className="pp-venda-item-total">{fmt(i.preco * i.qtd)}</span>

                    {temComp && (
                      <button type="button" title="Editar complementos"
                        onClick={() => {
                          const pr = produtosComPreco.find(x => x.id === i.produto_id)
                          const grupos = compMap[i.produto_id]
                          // Abre o modal JÁ preenchido com o que estava escolhido; só troca
                          // ao confirmar (se fechar no X, o item original continua).
                          if (pr && grupos?.length) setProdutoComp({ ...pr, grupos, _editId: i.id, _iniciais: i.complementos ?? [], _qtd: i.qtd })
                        }}
                        style={{ background: 'none', border: 'none', color: '#7c3aed', cursor: 'pointer', fontSize: 16, lineHeight: 1, padding: '0 2px', flexShrink: 0 }}>✏️</button>
                    )}
                    <button type="button" onClick={() => removeItem(i.id)} title="Remover"
                      style={{ background: 'none', border: 'none', color: '#ef4444', cursor: 'pointer', fontSize: 18, lineHeight: 1, padding: '0 2px', flexShrink: 0 }}>×</button>
                  </div>
                )
              })}
            </div>
          )}
        </div>

        {/* Cliente — busca os já cadastrados pelo nome */}
        <div style={{ marginBottom: 10 }}>
          <div style={{ display: 'flex', gap: 8 }}>
            <div style={{ flex: 1, position: 'relative' }}>
              <input
                value={nome}
                onChange={e => { setNome(e.target.value); setClienteSelId(null); setMsgCli(null); buscarClientes(e.target.value) }}
                placeholder="Nome ou telefone do cliente (busca os cadastrados)"
                style={inputSt}
                autoComplete="off"
              />
              {sugestoes.length > 0 && (
                <div style={{
                  position: 'absolute', top: 'calc(100% + 4px)', left: 0, right: 0, zIndex: 5,
                  background: 'var(--surface, #16161f)', border: '1px solid var(--border, #2a2a3a)',
                  borderRadius: 8, maxHeight: 200, overflowY: 'auto', boxShadow: '0 8px 24px rgba(0,0,0,.3)',
                }}>
                  {sugestoes.map(c => (
                    <button
                      key={c.id}
                      type="button"
                      onClick={() => selecionarCliente(c)}
                      style={{
                        display: 'block', width: '100%', textAlign: 'left', padding: '8px 11px',
                        background: 'transparent', border: 'none', borderBottom: '1px solid var(--border,#2a2a3a)',
                        cursor: 'pointer', color: 'var(--text)',
                      }}
                    >
                      <div style={{ fontSize: 13.5, fontWeight: 600 }}>{c.nome}</div>
                      <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                        {c.telefone || 'sem telefone'}{c.bairro ? ` · ${c.bairro}` : ''}
                      </div>
                    </button>
                  ))}
                </div>
              )}
            </div>
            <input value={telefone} onChange={e => { setTelefone(e.target.value); setClienteSelId(null) }} placeholder="Telefone (opcional)" style={{ ...inputSt, maxWidth: 160 }} />
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 6 }}>
            <button
              type="button"
              onClick={() => setCadastroAberto(true)}
              style={{
                background: 'none', border: '1px dashed var(--border, #2a2a3a)', borderRadius: 8,
                padding: '5px 10px', cursor: 'pointer',
                color: 'var(--primary, #a78bfa)', fontWeight: 700, fontSize: 12.5,
              }}
            >
              + Cadastrar novo cliente
            </button>
            {clienteSelId && <span style={{ fontSize: 12, color: '#16a34a', fontWeight: 700 }}>● cliente vinculado</span>}
            {msgCli && <span style={{ fontSize: 12, color: msgCli.includes('✓') ? '#16a34a' : 'var(--danger,#ef4444)' }}>{msgCli}</span>}
          </div>
        </div>

        {/* Tipo */}
        <div style={{ display: 'flex', gap: 8, marginBottom: 10 }}>
          <button type="button" style={tipoBtn('retirada')} onClick={() => setTipo('retirada')}>Balcão / Retirada</button>
          <button type="button" style={tipoBtn('entrega')} onClick={() => setTipo('entrega')}>Entrega</button>
        </div>

        {tipo === 'entrega' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 10 }}>
            <div style={{ position: 'relative' }}>
              <input
                value={cep}
                onChange={e => { setCep(e.target.value); buscarCepVenda(e.target.value) }}
                placeholder="CEP (preenche o endereço)"
                inputMode="numeric"
                style={inputSt}
              />
              {buscandoCepVenda && (
                <span style={{ position: 'absolute', right: 10, top: '50%', transform: 'translateY(-50%)', fontSize: 11.5, color: '#a78bfa', fontWeight: 600 }}>buscando...</span>
              )}
            </div>
            <div style={{ display: 'flex', gap: 8 }}>
              <div style={{ position: 'relative', flex: 1 }}>
                <input value={rua} style={inputSt} autoComplete="off"
                  placeholder="Rua (digite o nome e escolha)"
                  onChange={e => { setRua(e.target.value); setRuaSugAberta(true) }}
                  onFocus={() => setRuaSugAberta(true)} />
                {ruaSugAberta && ruaSug.length > 0 && (
                  <ListaDeRuas
                    sugestoes={ruaSug}
                    onFechar={() => setRuaSugAberta(false)}
                    onEscolher={async r => {
                      setRuaSug([]); setRuaSugAberta(false)
                      // ESCOLHEU UMA DO GOOGLE: ele devolve o endereço já
                      // separado (rua, número, bairro, cidade, CEP) e o ponto
                      // exato. A tela se preenche sozinha e o atendente só
                      // confere a foto do mapa.
                      if (r.place_id) {
                        setRua(r.logradouro || rua)
                        try {
                          const { data: g } = await supabase.functions.invoke('geocodificar-google', {
                            body: { place_id: r.place_id, mapa: true },
                          })
                          if (g?.ok) {
                            veioDoGoogle.current = true
                            const p = g.partes ?? {}
                            if (p.rua) setRua(p.rua)
                            if (p.numero) setNumero(p.numero)
                            if (p.bairro) setBairro(p.bairro)
                            if (p.cidade) setCidade(p.cidade)
                            const cg = String(p.cep ?? '').replace(/\D/g, '')
                            setCep(cg.length === 8 ? `${cg.slice(0, 5)}-${cg.slice(5)}` : '')
                            if (Number.isFinite(g.lat) && Number.isFinite(g.lng)) {
                              setRevisaoGoogle({
                                lat: g.lat, lng: g.lng, precisao: g.precisao ?? '',
                                formatado: g.formatado ?? '', mapa: g.mapa ?? null,
                              })
                            }
                          }
                        } catch { /* sem a função: fica o que ele digitou */ }
                        return
                      }
                      const c = String(r.cep ?? '').replace(/\D/g, '')
                      setRua(r.logradouro || rua)
                      if (r.bairro) setBairro(r.bairro)
                      if (r.localidade) setCidade(r.localidade)
                      // Rua do mapa não traz CEP: limpa o campo em vez de deixar o
                      // CEP da rua escolhida antes, que é de outro lugar.
                      setCep(c.length === 8 ? `${c.slice(0, 5)}-${c.slice(5)}` : '')
                    }}
                  />
                )}
              </div>
              <input value={numero} onChange={e => setNumero(e.target.value)} placeholder="Nº" style={{ ...inputSt, maxWidth: 90 }} />
            </div>
            <input value={complemento} onChange={e => setComplemento(e.target.value)}
              placeholder="Complemento / apartamento (ex.: Apto 302, Bloco B)" style={inputSt} />
            <div style={{ display: 'flex', gap: 8 }}>
              <input value={bairro} onChange={e => setBairro(e.target.value)} placeholder="Bairro" style={inputSt} />
              <input value={cidade} onChange={e => setCidade(e.target.value)} placeholder="Cidade" style={inputSt} />
            </div>
            <div>
              <div style={{ display: 'flex', gap: 8, alignItems: 'stretch' }}>
                <input value={taxa} onChange={e => { setTaxa(e.target.value); setCalcTaxa({ loading: false, msg: null }) }} placeholder="Taxa de entrega (R$)" inputMode="decimal" style={inputSt} />
                <button
                  type="button"
                  onClick={calcularTaxaPorEndereco}
                  disabled={calcTaxa.loading}
                  title="Calcular a taxa pela distância entre a loja e o endereço do cliente"
                  style={{
                    flexShrink: 0, padding: '0 12px', borderRadius: 8, cursor: calcTaxa.loading ? 'wait' : 'pointer',
                    border: '1.5px solid #7c3aed', background: 'rgba(124,58,237,.12)',
                    color: '#a78bfa', fontWeight: 700, fontSize: 12.5, whiteSpace: 'nowrap',
                  }}
                >
                  {calcTaxa.loading ? '⏳ Calculando...' : '📍 Calcular pela distância'}
                </button>
              </div>
              {calcTaxa.msg && (
                <div style={{
                  marginTop: 5, fontSize: 12, fontWeight: 600,
                  color: calcTaxa.msg.tipo === 'erro' ? 'var(--danger,#ef4444)' : calcTaxa.msg.tipo === 'aviso' ? '#eab308' : '#16a34a',
                }}>
                  {calcTaxa.msg.txt}
                </div>
              )}
            </div>

            {/* Ponto da entrega (mig 0238) — o que o entregador vai seguir */}
            {(() => {
              const pinConfirmado = !!pinSalvo && chaveEnderecoJS({ rua, numero, cidade }) === pinSalvo.ref
              const semNumero = !!rua.trim() && !numero.trim()
              const cor = pinConfirmado ? '#16a34a' : coordCliente ? '#eab308' : 'var(--text-muted,#9aa1ad)'
              const txt = pinConfirmado
                ? '📍 Ponto confirmado pelo cliente — o entregador vai direto na porta.'
                : semNumero
                  ? '📍 Falta o número: o ponto no mapa só é buscado depois dele (sem número o mapa chuta o meio da rua).'
                  : coordCliente
                    ? '📍 Ponto pelo mapa, aproximado. Peça a confirmação pro cliente marcar a casa dele.'
                    : '📍 Sem ponto no mapa — o entregador vai só pelo texto do endereço.'
              return (
                <div style={{
                  padding: '9px 11px', borderRadius: 8, background: 'var(--bg-alt,rgba(255,255,255,.03))',
                  border: '1px solid var(--border,#2a2f3a)',
                }}>
                  <div style={{ fontSize: 12, color: cor, fontWeight: 600, lineHeight: 1.5 }}>{txt}</div>

                  {/* O QUE O GOOGLE ACHOU — pro atendente conferir e decidir.
                      Três níveis, porque "achou" não quer dizer "achou a casa". */}
                  {revisaoGoogle && (() => {
                    const p = revisaoGoogle.precisao
                    const nivel = p === 'ROOFTOP'
                      ? { cor: '#16a34a', txt: '✅ Casa exata — o Google achou este número' }
                      : p === 'RANGE_INTERPOLATED'
                        ? { cor: '#16a34a', txt: '✅ Entre os números da rua — serve pro motoboy' }
                        : p === 'BAIRRO_NAO_CONFERE'
                          ? { cor: 'var(--danger,#ef4444)', txt: '🚫 BAIRRO DIFERENTE — essa rua existe em outro bairro. Confira!' }
                          : { cor: '#eab308', txt: '⚠️ Meio da rua — o número não existe no mapa. Confira.' }
                    return (
                      <div style={{
                        marginTop: 9, padding: '9px 10px', borderRadius: 8,
                        background: 'var(--surface,#15181f)', border: `1.5px solid ${nivel.cor}`,
                      }}>
                        <div style={{ fontSize: 12, fontWeight: 800, color: nivel.cor, lineHeight: 1.45 }}>{nivel.txt}</div>
                        {revisaoGoogle.formatado && (
                          <div style={{ fontSize: 12.5, color: 'var(--text)', marginTop: 4, lineHeight: 1.45 }}>
                            O mapa entendeu: <strong>{revisaoGoogle.formatado}</strong>
                          </div>
                        )}
                        {revisaoGoogle.mapa && (
                          <img src={revisaoGoogle.mapa} alt="Onde o ponto caiu no mapa"
                            style={{ width: '100%', maxWidth: 440, borderRadius: 8, marginTop: 7, display: 'block' }} />
                        )}
                        <div style={{ display: 'flex', gap: 7, flexWrap: 'wrap', marginTop: 8 }}>
                          <button type="button"
                            onClick={() => { setCoordCliente({ lat: revisaoGoogle.lat, lng: revisaoGoogle.lng }); setRevisaoGoogle(null) }}
                            style={{
                              padding: '7px 12px', borderRadius: 7, border: 'none', cursor: 'pointer',
                              background: '#16a34a', color: '#fff', fontWeight: 700, fontSize: 12.5,
                            }}>
                            ✔️ É aqui, salvar o ponto
                          </button>
                          {mapaArrastar && (
                            <ModalMapaEndereco
                              enderecoTexto={[rua, numero, bairro, cidade].filter(Boolean).join(', ')}
                              centroInicial={{ lat: revisaoGoogle.lat, lng: revisaoGoogle.lng }}
                              onFechar={() => setMapaArrastar(false)}
                              onConfirmar={(lat, lng) => {
                                // Ponto colocado pela PESSOA: vale mais que o do
                                // mapa, e é ele que vai pro motoboy.
                                setCoordCliente({ lat, lng })
                                pinDoCliente.current = true
                                setMapaArrastar(false)
                                setRevisaoGoogle(null)
                              }}
                            />
                          )}
                          <button type="button" onClick={() => setMapaArrastar(true)}
                            style={{
                              padding: '7px 12px', borderRadius: 7, cursor: 'pointer',
                              border: '1.5px solid #7c3aed', background: 'rgba(124,58,237,.12)',
                              color: '#a78bfa', fontWeight: 700, fontSize: 12.5,
                            }}>
                            📍 Arrastar o pino
                          </button>
                        </div>
                      </div>
                    )
                  })()}

                  {!pinConfirmado && (
                    <button
                      type="button" onClick={pedirConfirmacaoNoMapa} disabled={pinBusy || !rua.trim()}
                      style={{
                        marginTop: 7, padding: '7px 11px', borderRadius: 7,
                        border: '1.5px solid #7c3aed', background: 'rgba(124,58,237,.12)',
                        color: '#a78bfa', fontWeight: 700, fontSize: 12.5,
                        cursor: pinBusy ? 'wait' : 'pointer',
                      }}
                    >
                      {pinBusy ? '⏳ Gerando...' : '📲 Pedir confirmação no mapa'}
                    </button>
                  )}
                  {pinMsg && (
                    <div style={{
                      marginTop: 6, fontSize: 11.5, fontWeight: 600,
                      color: pinMsg.tipo === 'erro' ? 'var(--danger,#ef4444)' : pinMsg.tipo === 'aviso' ? '#eab308' : '#16a34a',
                    }}>
                      {pinMsg.txt}
                    </div>
                  )}
                  {pinLink && (
                    <div style={{ marginTop: 5, fontSize: 11, color: 'var(--text-muted,#9aa1ad)', wordBreak: 'break-all' }}>
                      {pinLink.url}
                    </div>
                  )}
                </div>
              )
            })()}
          </div>
        )}

        {/* Pagamento — só as formas ligadas em Minha Loja → Pagamento */}
        {pagamento === 'dividido' && (
          <div style={{ fontSize: 13, marginBottom: 8, padding: '8px 10px', borderRadius: 8, border: '1px solid #7c3aed', background: 'rgba(124,58,237,.10)' }}>
            Pago em duas formas: <b>{textoPagamento(pedidoEdicao)}</b>.
            <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 2 }}>Se o total mudar, a diferença vai na parte cobrada na entrega. Clicar numa forma abaixo troca pra forma única.</div>
          </div>
        )}
        <div style={{ display: 'flex', gap: 8, marginBottom: 10, flexWrap: 'wrap' }}>
          {FORMAS_PAGAMENTO.filter(f => formasLoja.includes(f.value)).map(f => (
            <button key={f.value} type="button" style={pagBtn(f.value)} onClick={() => setPagamento(f.value)}>
              {f.label}
            </button>
          ))}
          {/* FIADO E SO DO BALCAO (16/10/2026). Fica FORA de `formasLoja` de
              proposito: aquela lista e a mesma que monta o cardapio online, e
              fiado pra quem compra pela internet nao existe. Aqui quem decide e
              a vendedora, olhando pro cliente. */}
          <button type="button" style={pagBtn('fiado')} onClick={() => setPagamento('fiado')}>
            Fiado
          </button>
          {empresa?.saldo_cliente_ativo && (
            <button type="button" style={pagBtn('saldo')} onClick={() => setPagamento('saldo')}
              title="Abate do saldo que o cliente pagou adiantado">
              {`\ud83d\udcb0 Saldo${saldoSel != null ? ` (${fmt(saldoSel)})` : ''}`}
            </button>
          )}
        </div>
        {pagamento === 'saldo' && (
          <div style={{
            marginBottom: 10, padding: '8px 10px', borderRadius: 8, fontSize: 12.5,
            border: '1px solid #16a34a', background: 'rgba(34,197,94,.10)', color: '#16a34a', fontWeight: 600,
          }}>
            {clienteSelId
              ? 'O valor do pedido sai do saldo pr\u00e9-pago do cliente. Nada a cobrar na entrega.'
              : 'Escolha o cliente cadastrado ali em cima \u2014 sem ele n\u00e3o d\u00e1 pra abater o saldo.'}
          </div>
        )}
        {pagamento === 'fiado' && (
          <div style={{
            marginBottom: 10, padding: '8px 10px', borderRadius: 8, fontSize: 12.5,
            border: '1px solid #d97706', background: 'rgba(217,119,6,.10)', color: '#d97706', fontWeight: 600,
          }}>
            Vai entrar como d&iacute;vida do cliente, em Clientes &gt; Fiado.
            {' '}Preencha o cliente ali em cima &mdash; sem nome ningu&eacute;m tem como cobrar depois.
          </div>
        )}
        {pagamento === 'dinheiro' && (
          <input value={troco} onChange={e => setTroco(e.target.value)} placeholder="Troco para (R$) — opcional" inputMode="decimal" style={{ ...inputSt, marginBottom: 10 }} />
        )}

        <input value={obs} onChange={e => setObs(e.target.value)} placeholder="Observações (opcional)" style={{ ...inputSt, marginBottom: 14 }} />

        {/* Total em painel — é o número que o cliente pergunta e o caixa fala
            em voz alta. Em linha de 18px no meio do formulário ele se perdia
            entre os campos. Quando tem taxa, a conta aparece por cima, senão o
            valor "não bate" com a soma dos itens e vira discussão no balcão. */}
        <div className="pp-venda-total">
          {taxaNum > 0 && (
            <div className="pp-venda-total-conta">
              <span>Itens {fmt(subtotal)}</span>
              <span>+ entrega {fmt(taxaNum)}</span>
            </div>
          )}
          <div className="pp-venda-total-linha">
            <span className="pp-venda-total-rot">Total</span>
            <span className="pp-venda-total-val">{fmt(total)}</span>
          </div>
        </div>

        {erro && <p style={{ fontSize: 13, color: 'var(--danger, #ef4444)', margin: '0 0 10px' }}>{erro}</p>}
        {zapErro && (
          <p style={{ fontSize: 12.5, color: '#eab308', margin: '0 0 10px', lineHeight: 1.45 }}>
            Não deu pra enviar pelo WhatsApp da loja: {zapErro} — abri o app com a mensagem pronta.
          </p>
        )}

        <div className="pp-modal-actions">
          <button type="button" className="pp-modal-btn-secondary" onClick={editando ? onFechar : cancelar}>Cancelar</button>
          <button
            type="button"
            className="pp-modal-btn-secondary"
            style={podeMandarZap
              ? { borderColor: '#16a34a', color: '#16a34a' }
              : { opacity: .45, cursor: 'not-allowed' }}
            disabled={!podeMandarZap}
            title={podeMandarZap
              ? 'Abre o WhatsApp com o pedido escrito pra você só enviar'
              : 'Preencha o telefone do cliente e adicione ao menos um item'}
            onClick={mandarNoZap}
          >
            {zapStatus === 'enviando' ? 'Enviando...'
              : zapStatus === 'ok' ? '✅ Enviado'
              : zapStatus === 'manual' ? '💬 Mandar de novo'
              : '💬 Mandar pro cliente'}
          </button>
          <button
            type="button"
            className="pp-modal-btn-danger"
            style={{ background: '#7c3aed', borderColor: '#7c3aed' }}
            disabled={salvando || itens.length === 0}
            onClick={concluir}
          >
            {salvando ? 'Salvando...' : `${editando ? 'Salvar alterações' : 'Concluir venda'} · ${fmt(total)}`}
          </button>
        </div>

        </div>{/* fim da coluna da direita */}
        </div>{/* fim do grid */}
      </div>
    </div>

    {cadastroAberto && (
      <ModalNovoCliente
        empresa={empresa}
        initialNome={nome}
        initialTel={telefone}
        onFechar={() => setCadastroAberto(false)}
        onSalvo={aoCadastrarCliente}
      />
    )}

    {produtoComp && (
      <ModalComplementos
        produto={produtoComp}
        iniciais={produtoComp._iniciais ?? []}
        onFechar={() => setProdutoComp(null)}
        onEnviarLista={onEnviarLista || undefined}
        enviandoLista={enviandoLista}
        onConfirmar={(prod, selecoes, precoUnit, qtdItem, adicionalUnit) => {
          // Edição: tira a linha antiga e recria com a escolha nova, mantendo a
          // qtd — menos no atacado, onde a quantidade É a soma dos sabores e
          // acabou de ser recontada.
          const atacado = selecoes.some(s => s.absoluto)
          if (produtoComp._editId) {
            removeItem(produtoComp._editId)
            adicionarComComplementos(prod, selecoes, precoUnit, atacado ? qtdItem : produtoComp._qtd, qtdItem, adicionalUnit)
          } else {
            adicionarComComplementos(prod, selecoes, precoUnit, undefined, qtdItem, adicionalUnit)
          }
        }}
      />
    )}
    </>
  )
}

// ── Card de pedido ──────────────────────────────────────────
// Seletor pra o gestor atrelar um entregador a um pedido (ex.: pedido do iFood
// que foi despachado sem motoboy). Ao escolher, o pedido passa a aparecer no
// app daquele entregador.
function SeletorEntregador({ entregadores = [], onAtribuir, pedidoId }) {
  if (!entregadores.length) {
    return (
      <p style={{ fontSize: 12, color: 'var(--text-muted)', textAlign: 'center', margin: '0 0 8px' }}>
        Nenhum entregador cadastrado ainda.
      </p>
    )
  }
  return (
    <select
      defaultValue=""
      onChange={e => { if (e.target.value) onAtribuir?.(pedidoId, e.target.value) }}
      style={{
        width: '100%', padding: '9px 12px', borderRadius: 8, marginBottom: 8,
        border: '1.5px solid var(--border)', background: 'var(--surface)',
        color: 'var(--text)', fontSize: 14, fontWeight: 600, cursor: 'pointer',
      }}
    >
      <option value="">🛵 Atribuir / trocar entregador...</option>
      {entregadores.map(en => <option key={en.id} value={en.id}>{en.nome}</option>)}
    </select>
  )
}

// Card de configuração da impressora do CELULAR (Bluetooth / Web Bluetooth).
// Isolado do FWC — só conecta e testa a térmica Bluetooth pelo Chrome do Android.
// Mesma lista do filtro do app FWC. Duplicada de propósito: a de lá vive dentro
// do componente principal e é enviada pro app do PC; esta fica no navegador.
const ORIGENS_IMPRESSORA = [
  { k: 'mesa', lbl: 'Mesa (comandas)' },
  { k: 'whatsapp', lbl: 'WhatsApp' },
  { k: 'ifood', lbl: 'iFood' },
  { k: 'balcao', lbl: 'Balcão' },
  { k: 'cardapio', lbl: 'Cardápio (loja online)' },
  { k: 'app', lbl: 'App' },
]

function ImpressoraCelularPanel({ empresa }) {
  const [conectada, setConectada] = useState(false)
  const [nome, setNome] = useState(null)
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState(null)
  const semBt = typeof navigator !== 'undefined' && !navigator.bluetooth

  // Religa a impressora sozinho quando a tela volta a ficar visível (ex.: o dono
  // saiu pro WhatsApp e voltou — o Android derruba o Bluetooth em background).
  // Assim ele não precisa clicar "Conectar" de novo toda vez.
  useEffect(() => {
    let vivo = true
    async function tentar() {
      if (document.visibilityState !== 'visible') return
      try {
        const mod = await import('../utils/imprimirBluetooth')
        if (mod.estaConectada()) { if (vivo) { setConectada(true); setNome(mod.nomeImpressora()) } return }
        const ok = await mod.reconectarSilencioso()
        if (!vivo) return
        setConectada(ok)
        if (ok) setNome(mod.nomeImpressora())
      } catch { /* ignora */ }
    }
    tentar()
    document.addEventListener('visibilitychange', tentar)
    window.addEventListener('focus', tentar)
    // O selo "conectada" só era conferido ao abrir a tela: a impressora religava
    // sozinha por trás (vigia do módulo, ou na hora de imprimir) e a tela seguia
    // dizendo "Conectar impressora" com o papel saindo (Saidera, 13/11/2026).
    // Olha o estado de verdade a cada 2s — só leitura, não tenta conectar.
    let mod = null
    import('../utils/imprimirBluetooth').then(m => { mod = m }).catch(() => {})
    const olhar = setInterval(() => {
      if (!vivo || !mod) return
      const c = mod.estaConectada()
      setConectada(c)
      if (c) setNome(mod.nomeImpressora())
    }, 2000)
    return () => { vivo = false; clearInterval(olhar); document.removeEventListener('visibilitychange', tentar); window.removeEventListener('focus', tentar) }
  }, [])

  async function rodar(fn, okTxt) {
    setBusy(true); setMsg(null)
    try {
      const mod = await import('../utils/imprimirBluetooth')
      await fn(mod)
      setConectada(true); setNome(mod.nomeImpressora())
      setMsg({ ok: true, txt: okTxt })
    } catch (e) { setMsg({ ok: false, txt: e?.message || 'Falhou' }) }
    finally { setBusy(false) }
  }
  // Papel desta impressora (mig 0184). Fica no navegador DESTE aparelho, igual
  // ao pareamento — é o que faz um celular ser o da cozinha e outro o da frente.
  const [setor, setSetorLocal] = useState('tudo')
  useEffect(() => {
    import('../utils/imprimirBluetooth').then(m => setSetorLocal(m.setorDaImpressora())).catch(() => {})
  }, [])
  async function escolherSetor(v) {
    setSetorLocal(v)
    try { const m = await import('../utils/imprimirBluetooth'); m.definirSetorDaImpressora(v) } catch { /* ok */ }
  }

  // O que esta impressora imprime, por origem. Mesma lista do app do PC — mas
  // guardada aqui no navegador, porque no celular não existe app pra guardar.
  const [origens, setOrigens] = useState({})
  useEffect(() => {
    import('../utils/imprimirBluetooth').then(m => setOrigens(m.origensDaImpressora())).catch(() => {})
  }, [])
  async function alternarOrigem(k) {
    const nova = origens[k] === false
    setOrigens(prev => ({ ...prev, [k]: nova }))
    try { const m = await import('../utils/imprimirBluetooth'); m.definirOrigemDaImpressora(k, nova) } catch { /* ok */ }
  }

  const conectar = () => rodar(m => m.conectarImpressoraCelular(), 'Conectada! Agora use o botão 📱🖨️ nos pedidos.')
  const testar = () => rodar(m => m.imprimirTesteCelular(empresa || {}), 'Enviei um cupom de teste!')
  // Larga a impressora de vez: este celular para de religar sozinho e deixa a
  // térmica livre pro aparelho que é a estação da loja.
  async function esquecer() {
    if (!window.confirm('Este celular vai largar a impressora e parar de se conectar nela sozinho. Continuar?')) return
    setBusy(true); setMsg(null)
    try {
      const m = await import('../utils/imprimirBluetooth')
      await m.esquecerImpressora()
      setConectada(false); setNome(null)
      setMsg({ ok: true, txt: 'Pronto: este celular largou a impressora.' })
    } catch (e) { setMsg({ ok: false, txt: e?.message || 'Falhou' }) }
    finally { setBusy(false) }
  }

  const btn = (bg, outline) => ({ padding: '10px 14px', borderRadius: 8, border: outline ? '1px solid #2563eb' : 'none', cursor: busy ? 'wait' : 'pointer', background: bg, color: outline ? '#2563eb' : '#fff', fontWeight: 800, fontSize: 13, opacity: (busy || semBt) ? .6 : 1 })
  return (
    <div style={{ border: '2px solid #2563eb', borderRadius: 10, padding: 14, display: 'flex', flexDirection: 'column', gap: 10, background: 'rgba(37,99,235,0.07)' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <span style={{ fontSize: 14, fontWeight: 800 }}>📱🖨️ Impressora do celular (Bluetooth)</span>
        {conectada && <span style={{ fontSize: 11, color: '#16a34a', fontWeight: 800 }}>● conectada</span>}
      </div>
      <div style={{ fontSize: 12.5, color: 'var(--text-muted)', lineHeight: 1.5 }}>
        {ehAppNativo()
          ? <>Pra imprimir só pelo <b>celular</b> numa térmica Bluetooth, sem PC. Ligue a impressora e conecte aqui.</>
          : <>Pra imprimir só pelo <b>celular</b> numa térmica Bluetooth, sem PC. Abra este gestor no <b>Chrome do Android</b> ou no app <b>FWC Gestor</b>, ligue a impressora e conecte aqui.</>}
      </div>
      {semBt && <div style={{ fontSize: 12, color: '#dc2626', fontWeight: 700 }}>⚠️ Este navegador não tem Bluetooth. Abra pelo Chrome no Android.</div>}
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <button type="button" disabled={busy || semBt} onClick={conectar} style={btn('#2563eb', false)}>{busy ? '…' : (conectada ? 'Reconectar' : 'Conectar impressora')}</button>
        <button type="button" disabled={busy || semBt} onClick={testar} style={btn('transparent', true)}>Imprimir teste</button>
      </div>
      {!semBt && (
        <div style={{ fontSize: 12, lineHeight: 1.5, color: 'var(--text-muted)' }}>
          A impressora só aceita <b>um celular por vez</b>. Este celular não é o da impressora?{' '}
          <button type="button" disabled={busy} onClick={esquecer}
            style={{ background: 'none', border: 'none', padding: 0, color: '#dc2626', fontWeight: 800, fontSize: 12, textDecoration: 'underline', cursor: 'pointer' }}>
            Esquecer impressora neste celular
          </button>
        </div>
      )}
      {nome && <div style={{ fontSize: 12, color: 'var(--text)' }}>Impressora: <b>{nome}</b></div>}
      {conectada && (
        <div style={{ fontSize: 12, lineHeight: 1.5, color: '#a16207', background: 'rgba(234,179,8,.10)', border: '1px solid #eab308', borderRadius: 8, padding: '9px 11px' }}>
          📌 <b>Este aparelho é a impressora da loja.</b> O garçom lança do celular dele e o papel sai <b>aqui</b> —
          então deixe esta tela aberta e o aparelho <b>na tomada</b>. Enquanto a impressora estiver ligada a tela fica
          acesa sozinha; se você fechar o gestor ou o celular desligar, o pedido não sai.
        </div>
      )}
      {msg && <div style={{ fontSize: 12, color: msg.ok ? '#16a34a' : '#dc2626', fontWeight: 600 }}>{msg.ok ? '✓ ' : '⚠️ '}{msg.txt}</div>}
      <div style={{ borderTop: '1px solid var(--border, #2a2a3a)', paddingTop: 10, display: 'flex', flexDirection: 'column', gap: 6 }}>
        <span style={{ fontSize: 13, fontWeight: 800 }}>O que ESTA impressora imprime</span>
        <select value={setor} onChange={e => escolherSetor(e.target.value)} style={{
          width: '100%', padding: '9px 10px', borderRadius: 8, fontSize: 13, fontWeight: 700,
          border: '1px solid var(--border, #2a2a3a)', background: 'var(--bg, #0f0f1a)', color: 'var(--text)',
        }}>
          <option value="tudo">📄 Tudo</option>
          <option value="cozinha">🍳 Só cozinha</option>
          <option value="frente">🧾 Só frente (salão)</option>
        </select>
        <div style={{ fontSize: 11.5, color: 'var(--text-muted)', lineHeight: 1.5 }}>
          {setor === 'cozinha'
            ? 'Só os itens de categoria marcada como Cozinha. Conta, pré-conta e fechamento NÃO saem aqui.'
            : setor === 'frente'
              ? 'Tudo que NÃO é da cozinha, mais conta, pré-conta e fechamento.'
              : 'Uma impressora só: sai tudo, como sempre. Marque o setor de cada categoria em Produtos → Categorias antes de dividir.'}
        </div>
      </div>

      <div style={{ borderTop: '1px solid var(--border, #2a2a3a)', paddingTop: 10, display: 'flex', flexDirection: 'column', gap: 6 }}>
        <span style={{ fontSize: 13, fontWeight: 800 }}>De onde ela imprime</span>
        <div style={{ fontSize: 11.5, color: 'var(--text-muted)', lineHeight: 1.45, marginBottom: 2 }}>
          Desligue o que NÃO deve sair neste aparelho. Ex.: celular da cozinha = só <b>Mesa</b>.
        </div>
        {ORIGENS_IMPRESSORA.map(({ k, lbl }) => (
          <ToggleRow key={k} label={lbl} ativo={origens[k] !== false} onToggle={() => alternarOrigem(k)} />
        ))}
      </div>
      <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>Se a impressora não aparecer na lista do Chrome, ela é Bluetooth "Classic" — aí usamos o app RawBT.</div>
    </div>
  )
}

// Botão "Atualizar o app agora" — força pegar a versão nova na hora (limpa os
// caches do PWA e recarrega). Garantia manual caso a atualização automática
// demore no celular. Igual ao "Atualizar agora" da Impressora FWC.
function AtualizarAppCard() {
  const [busy, setBusy] = useState(false)
  async function atualizar() {
    setBusy(true)
    try {
      if ('serviceWorker' in navigator) {
        const regs = await navigator.serviceWorker.getRegistrations()
        await Promise.all(regs.map(r => r.update().catch(() => {})))
      }
      if (typeof caches !== 'undefined') {
        const keys = await caches.keys()
        await Promise.all(keys.map(k => caches.delete(k)))
      }
    } catch { /* ignora e recarrega mesmo assim */ }
    window.location.reload()
  }
  return (
    <div style={{ border: '1px solid var(--border)', borderRadius: 10, padding: 14, display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
      <button type="button" onClick={atualizar} disabled={busy} title="Pegar a versão mais nova agora"
        style={{ width: 44, height: 44, borderRadius: '50%', border: 'none', cursor: busy ? 'wait' : 'pointer', background: '#2563eb', color: '#fff', fontSize: 20, fontWeight: 800, display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0, opacity: busy ? .6 : 1 }}>
        {busy ? '…' : '🔄'}
      </button>
      <div style={{ fontSize: 12.5 }}>
        <b>Atualizar o app agora</b>
        <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>Pega a versão mais nova na hora, sem precisar limpar cache na mão.</div>
      </div>
    </div>
  )
}

// CÓDIGO DE COLETA DO IFOOD — o entregador deles chega no balcão e FALA um
// código; a loja digita aqui e a gente valida no iFood.
//
// Não é obrigatório pro iFood: o entregador leva a sacola com ou sem isso.
// Serve de prova. Se amanhã alguém disser que não retirou o pedido na loja, a
// validação registrada no iFood responde. Por isso o texto fala em "conferir"
// e nada aqui trava o pedido.
//
// Não confundir com o código do CLIENTE (esse é na porta, no fim da entrega).
//
// A REGRA (decisão do usuário, 13/10): um botão só, e o código é opcional.
//   campo vazio          -> libera direto, sem conferir nada
//   4 dígitos e bate     -> confere no iFood e libera
//   4 dígitos e não bate -> NÃO libera, fica vermelho
//
// O motivo de não exigir: na correria a pessoa não pergunta o código, e um
// pedido preso na tela esperando digitação atrapalha mais do que ajuda.
// ONDE ESTÁ O MOTOQUEIRO DO IFOOD
// Quando a entrega é do iFood, eles avisam cada etapa do entregador deles.
// A cozinha quer saber uma coisa só: já tem alguém vindo buscar? E o balcão:
// ele já está na porta? Uma linha resolve os dois.
const ETAPA_MOTOBOY = {
  designado:     { txt: 'Motoboy do iFood designado',        cor: '#a16207', fundo: 'rgba(245,158,11,.14)' },
  indo_loja:     { txt: 'Motoboy do iFood a caminho da loja', cor: '#a16207', fundo: 'rgba(245,158,11,.14)' },
  na_loja:       { txt: 'Motoboy chegou na loja',             cor: '#15803d', fundo: 'rgba(22,163,74,.16)' },
  coletou:       { txt: 'Motoboy pegou o pedido',             cor: '#15803d', fundo: 'rgba(22,163,74,.16)' },
  indo_cliente:  { txt: 'Motoboy a caminho do cliente',       cor: '#6d28d9', fundo: 'rgba(139,92,246,.14)' },
  no_cliente:    { txt: 'Motoboy chegou no cliente',          cor: '#6d28d9', fundo: 'rgba(139,92,246,.14)' },
  sem_motoqueiro:{ txt: 'Sem motoboy ainda (o iFood está procurando)', cor: '#b45309', fundo: 'rgba(245,158,11,.14)' },
}

function MotoboyIfood({ pedido }) {
  const e = ETAPA_MOTOBOY[pedido.ifood_entregador_etapa]
  if (!e) return null
  const hora = pedido.ifood_entregador_em
    ? new Date(pedido.ifood_entregador_em).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })
    : null
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', margin: '6px 0 0',
      padding: '6px 10px', borderRadius: 8, background: e.fundo, color: e.cor, fontSize: 12.5, fontWeight: 700 }}>
      <span>🛵 {e.txt}</span>
      {pedido.ifood_entregador_nome && <span style={{ fontWeight: 600 }}>· {pedido.ifood_entregador_nome}</span>}
      {hora && <span style={{ fontWeight: 600, opacity: .85 }}>· {hora}</span>}
      {pedido.ifood_codigo_coleta && <span style={{ fontWeight: 800 }}>· código {pedido.ifood_codigo_coleta}</span>}
    </div>
  )
}

function CodigoColetaIfood({ pedido, onLiberar }) {
  const [digitos, setDigitos] = useState(['', '', '', ''])
  const [estado, setEstado] = useState(null) // null | 'validando' | erro (texto)
  const refs = useRef([])

  const jaValidado = !!pedido.ifood_coleta_validada_at
  const codigo = digitos.join('')
  const incompleto = codigo.length > 0 && codigo.length < 4

  function digitou(i, v) {
    const d = v.replace(/\D/g, '').slice(-1)
    const novos = [...digitos]
    novos[i] = d
    setDigitos(novos)
    if (estado && estado !== 'validando') setEstado(null)
    if (d && i < 3) refs.current[i + 1]?.focus()
  }

  function apagou(i, e) {
    if (e.key === 'Backspace' && !digitos[i] && i > 0) {
      const novos = [...digitos]
      novos[i - 1] = ''
      setDigitos(novos)
      refs.current[i - 1]?.focus()
    }
  }

  // Um clique, três caminhos. Quem decide é o que está digitado.
  async function entregar() {
    // Nada digitado = a loja não perguntou o código. Libera e segue a vida.
    if (!codigo) { onLiberar(); return }
    if (incompleto) {
      setEstado('O código tem 4 dígitos. Complete, ou apague tudo pra entregar sem conferir.')
      return
    }
    setEstado('validando')
    try {
      const { data, error } = await supabase.functions.invoke('ifood-integration', {
        body: { acao: 'validar_codigo_coleta', pedido_id: pedido.id, codigo },
      })
      // ANTES: qualquer falha virava "esse código não bate", e a loja ia
      // procurar erro no entregador. Só que o iFood recusa por vários motivos
      // que não têm nada a ver com o código — recurso não habilitado pra loja,
      // entrega que não é dele, pedido que já saiu do estado de coleta — e aí
      // o lojista fica tentando de novo um código que estava certo (Braseiro,
      // 15/10/2026). Agora cada caso diz o que é, e o que fazer.
      if (error) {
        setEstado('Não deu pra falar com o iFood agora. Apague o código pra entregar sem conferir.')
        return
      }
      if (data?.recusadoPeloIfood) {
        setEstado(`O iFood não aceitou conferir este pedido (erro ${data.status ?? '?'}). Não é o código: pode ser que a conferência não esteja liberada pra loja, ou que a entrega não seja do iFood. Apague o código e entregue — conferir não é obrigatório.`)
        return
      }
      // 200 com valid:false = aí sim o código está errado. NÃO libera: pode ser
      // pedido trocado, ou alguém que não é o entregador.
      if (!data?.valid) {
        setEstado('Esse código não bate com o deste pedido. Confira com o entregador antes de entregar.')
        setDigitos(['', '', '', ''])
        refs.current[0]?.focus()
        return
      }
      onLiberar()
    } catch {
      setEstado('Não deu pra falar com o iFood agora. Apague o código pra entregar sem conferir.')
    }
  }

  if (jaValidado) {
    return (
      <p style={{ textAlign: 'center', fontSize: 12.5, fontWeight: 700, color: '#16a34a', margin: '0 0 10px' }}>
        ✅ Coleta conferida — ficou registrado no iFood
      </p>
    )
  }

  return (
    <div style={{ marginBottom: 10 }}>
      <p style={{ fontSize: 12, color: 'var(--text-muted)', textAlign: 'center', margin: '0 0 6px' }}>
        Código de coleta do entregador <span style={{ opacity: .7 }}>(opcional)</span>
      </p>
      <div style={{ display: 'flex', gap: 8, justifyContent: 'center', margin: '0 0 8px' }}>
        {[0, 1, 2, 3].map(i => (
          <input key={i} ref={el => { refs.current[i] = el }}
            value={digitos[i]} onChange={e => digitou(i, e.target.value)} onKeyDown={e => apagou(i, e)}
            inputMode="numeric" maxLength={1} aria-label={`Dígito ${i + 1} do código de coleta`}
            style={{ width: 40, height: 46, textAlign: 'center', fontSize: 20, fontWeight: 800,
              borderRadius: 8, border: '1.5px solid var(--border)',
              background: 'var(--surface)', color: 'var(--text)' }} />
        ))}
      </div>
      {typeof estado === 'string' && estado !== 'validando' && (
        <p style={{ fontSize: 11.5, color: '#ef4444', textAlign: 'center', margin: '0 0 8px' }}>{estado}</p>
      )}
      {/* Sempre clicável: sem código entrega direto, com código confere antes. */}
      <button type="button" className="pp-btn pp-btn-avancar" disabled={estado === 'validando'}
        onClick={entregar} style={{ width: '100%' }}>
        {estado === 'validando' ? 'Conferindo…'
          : codigo.length === 4 ? '🔒 Conferir e entregar'
          : '🛵 Entreguei ao entregador'}
      </button>
      <p style={{ fontSize: 11, color: 'var(--text-muted)', textAlign: 'center', margin: '6px 0 0', lineHeight: 1.35 }}>
        Sem digitar nada, entrega direto. Se digitar, só libera se bater.
      </p>
    </div>
  )
}

// TROCA DA FORMA DE PAGAMENTO
//
// O cliente escolhe PIX no site e paga em dinheiro na porta. Antes isso so
// tinha conserto em pedido de balcao; no delivery ficava errado e o caixa nao
// fechava. Aqui a correcao e so do pagamento: nao mexe em item, valor nem
// endereco, porque quem corrige na correria nao pode ter como errar o resto.
//
// "Fiado" so existe AQUI, na troca feita pela loja (26/10): a troca cria a
// divida em `vendas` junto, igual ao + Vender. Cliente nunca ve fiado no
// cardapio/app/link - e cliente que paga por mes pede em dinheiro e a loja
// converte. Fora so o iFood, que ja veio pago pela plataforma.
const FORMAS_TROCA = [
  { id: 'dinheiro', label: '\ud83d\udcb5 Dinheiro' },
  { id: 'pix_entrega', label: '\ud83d\udcf1 PIX na entrega' },
  { id: 'debito', label: '\ud83d\udcb3 D\u00e9bito' },
  { id: 'credito', label: '\ud83d\udcb3 Cr\u00e9dito' },
  { id: 'vale', label: '\ud83c\udf7d\ufe0f Vale-refei\u00e7\u00e3o' },
  { id: 'fiado', label: '\ud83d\udcd2 Fiado', soBalcao: true },
  { id: 'saldo', label: '\ud83d\udcb0 Saldo do cliente', soSaldo: true },
]

// Formas que podem entrar numa divisao (fiado fica de fora: divida e do pedido inteiro).
const FORMAS_DIVIDIR = FORMAS_TROCA.filter(f => f.id !== 'fiado' && !f.soSaldo)
const paraNum = (v) => Math.round(parseFloat(String(v ?? '').replace(',', '.')) * 100) / 100
const paraTxt = (n) => (Number.isFinite(n) ? n.toFixed(2).replace('.', ',') : '')

function ModalTrocaPagamento({ pedido, onFechar, onSalvar, saldoAtivo }) {
  useVoltarFecha(true, onFechar) // botão voltar do celular fecha esta janela
  const [forma, setForma] = useState(pedido?.forma_pagamento && pedido.forma_pagamento !== 'dividido' ? pedido.forma_pagamento : 'dinheiro')
  const [troco, setTroco] = useState(pedido?.troco_para ? String(pedido.troco_para).replace('.', ',') : '')
  const [salvando, setSalvando] = useState(false)
  // Dividir em 2 formas (o cliente pediu com uma e pagou com duas na porta).
  const partesAntes = Array.isArray(pedido?.pagamentos) && pedido.pagamentos.length === 2 ? pedido.pagamentos : null
  const [dividir, setDividir] = useState(!!partesAntes)
  const [formaA, setFormaA] = useState(partesAntes?.[0]?.forma ?? 'debito')
  const [formaB, setFormaB] = useState(partesAntes?.[1]?.forma ?? 'dinheiro')
  const [valorA, setValorA] = useState(partesAntes ? paraTxt(Number(partesAntes[0].valor)) : '')
  const [trocoDiv, setTrocoDiv] = useState(() => {
    const t = partesAntes?.find(x => x.forma === 'dinheiro')?.troco_para
    return t ? String(t).replace('.', ',') : ''
  })
  if (!pedido) return null

  const totalPed = Math.round(Number(pedido.total || 0) * 100) / 100
  const trocoNum = paraNum(troco)
  const trocoValido = !troco || (Number.isFinite(trocoNum) && trocoNum >= Number(pedido.total || 0))

  // Divisao: a parte B e sempre o que sobra, entao a soma fecha sozinha.
  const vA = paraNum(valorA)
  const vB = Number.isFinite(vA) ? Math.round((totalPed - vA) * 100) / 100 : NaN
  const divOk = dividir && Number.isFinite(vA) && vA > 0 && vB > 0 && formaA !== formaB
  const formaDin = formaA === 'dinheiro' ? 'A' : formaB === 'dinheiro' ? 'B' : null
  const valorDin = formaDin === 'A' ? vA : formaDin === 'B' ? vB : 0
  const trocoDivNum = paraNum(trocoDiv)
  const trocoDivValido = !trocoDiv || !formaDin || (Number.isFinite(trocoDivNum) && trocoDivNum >= valorDin)
  const podeSalvar = dividir ? (divOk && trocoDivValido) : trocoValido

  async function confirmar() {
    if (!podeSalvar) return
    setSalvando(true)
    if (dividir) {
      const partes = [
        { forma: formaA, valor: vA, ...(formaA === 'dinheiro' && trocoDiv ? { troco_para: trocoDivNum } : {}) },
        { forma: formaB, valor: vB, ...(formaB === 'dinheiro' && trocoDiv ? { troco_para: trocoDivNum } : {}) },
      ]
      await onSalvar(pedido, 'dividido', null, partes)
    } else {
      await onSalvar(pedido, forma, forma === 'dinheiro' && troco ? trocoNum : null)
    }
    setSalvando(false)
  }

  const seletorForma = (valor, onChange) => (
    <select value={valor} onChange={e => onChange(e.target.value)}
      style={{ flex: 1, minWidth: 0, padding: '9px 8px', borderRadius: 8, border: '1.5px solid var(--border)',
        background: 'var(--surface)', color: 'var(--text)', fontSize: 14, fontWeight: 700 }}>
      {/* forma que o pedido já tem mas não está na lista (ex.: 'alelo'): aparece como está */}
      {valor && !FORMAS_DIVIDIR.some(f => f.id === valor) && <option value={valor}>{nomeForma(valor)}</option>}
      {FORMAS_DIVIDIR.map(f => <option key={f.id} value={f.id}>{f.label}</option>)}
    </select>
  )
  const campoValor = { width: 110, padding: '9px 10px', borderRadius: 8, border: '1.5px solid var(--border)',
    background: 'var(--surface)', color: 'var(--text)', fontSize: 14, fontWeight: 700, textAlign: 'right' }

  return (
    <div className="pp-modal-overlay" onClick={onFechar} style={{ zIndex: 220 }}>
      <div className="pp-modal" onClick={e => e.stopPropagation()}>
        <p className="pp-modal-titulo">
          Como o cliente pagou o #{pedido.numero_pedido ?? String(pedido.id).slice(-4).toUpperCase()}?
        </p>
        <p style={{ fontSize: 13, color: 'var(--text-muted)', margin: '2px 0 14px' }}>
          Estava como <strong>{nomeForma(pedido.forma_pagamento)}</strong> &middot; total {fmt(pedido.total)}
        </p>

        {!dividir && (
        <div style={{ display: 'grid', gap: 8 }}>
          {FORMAS_TROCA.filter(f => (!f.soBalcao || pedido.origem !== 'ifood') && (!f.soSaldo || (saldoAtivo && pedido.cliente_id))).map(f => (
            <button key={f.id} type="button" onClick={() => setForma(f.id)}
              style={{ padding: '11px 14px', borderRadius: 10, cursor: 'pointer', textAlign: 'left',
                fontSize: 14, fontWeight: 700,
                border: `1.5px solid ${forma === f.id ? 'var(--primary)' : 'var(--border)'}`,
                background: forma === f.id ? 'var(--primary-bg)' : 'var(--surface)',
                color: forma === f.id ? 'var(--primary)' : 'var(--text)' }}>
              {f.label}
            </button>
          ))}
        </div>
        )}

        {pedido.origem !== 'ifood' && (
          <button type="button" onClick={() => setDividir(d => !d)}
            style={{ marginTop: 10, width: '100%', padding: '10px 14px', borderRadius: 10, cursor: 'pointer',
              fontSize: 13.5, fontWeight: 800, border: `1.5px dashed ${dividir ? 'var(--primary)' : 'var(--border)'}`,
              background: dividir ? 'var(--primary-bg)' : 'transparent', color: dividir ? 'var(--primary)' : 'var(--text)' }}>
            {dividir ? '✔ Dividido em 2 formas (toque pra voltar a 1 só)' : '✂️ Pagou em 2 formas? Dividir'}
          </button>
        )}

        {dividir && (
          <div style={{ marginTop: 12, display: 'grid', gap: 8 }}>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
              {seletorForma(formaA, setFormaA)}
              <input value={valorA} onChange={e => setValorA(e.target.value)} placeholder="R$" inputMode="decimal" style={campoValor} />
            </div>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
              {seletorForma(formaB, setFormaB)}
              <div style={{ ...campoValor, border: '1.5px solid transparent', background: 'transparent' }}>
                {vB > 0 ? fmt(vB) : '—'}
              </div>
            </div>
            <p style={{ fontSize: 12, color: 'var(--text-muted)', margin: 0 }}>
              Digite só a primeira parte; a segunda é o que sobra do total ({fmt(totalPed)}).
            </p>
            {formaA === formaB && <p style={{ fontSize: 12, color: 'var(--danger)', margin: 0 }}>Escolha duas formas diferentes.</p>}
            {Number.isFinite(vA) && vA > 0 && !(vB > 0) && (
              <p style={{ fontSize: 12, color: 'var(--danger)', margin: 0 }}>A primeira parte tem que ser menor que o total.</p>
            )}
            {formaDin && (
              <div>
                <label style={{ fontSize: 13, fontWeight: 700 }}>Dinheiro: pagou com quanto? (troco)</label>
                <input value={trocoDiv} onChange={e => setTrocoDiv(e.target.value)} placeholder="deixe vazio se pagou certo"
                  inputMode="decimal"
                  style={{ width: '100%', marginTop: 4, padding: '9px 11px', borderRadius: 8,
                    border: `1.5px solid ${trocoDivValido ? 'var(--border)' : 'var(--danger)'}`,
                    background: 'var(--surface)', color: 'var(--text)', fontSize: 14 }} />
                {!trocoDivValido && (
                  <p style={{ fontSize: 12, color: 'var(--danger)', margin: '4px 0 0' }}>
                    Tem que ser pelo menos a parte em dinheiro ({fmt(valorDin)}).
                  </p>
                )}
              </div>
            )}
          </div>
        )}

        {!dividir && forma === 'dinheiro' && (
          <div style={{ marginTop: 12 }}>
            <label style={{ fontSize: 13, fontWeight: 700 }}>Pagou com quanto? (troco)</label>
            <input value={troco} onChange={e => setTroco(e.target.value)} placeholder="deixe vazio se pagou certo"
              inputMode="decimal"
              style={{ width: '100%', marginTop: 4, padding: '9px 11px', borderRadius: 8,
                border: `1.5px solid ${trocoValido ? 'var(--border)' : 'var(--danger)'}`,
                background: 'var(--surface)', color: 'var(--text)', fontSize: 14 }} />
            {!trocoValido && (
              <p style={{ fontSize: 12, color: 'var(--danger)', margin: '4px 0 0' }}>
                Tem que ser pelo menos o total ({fmt(pedido.total)}).
              </p>
            )}
          </div>
        )}

        <div style={{ display: 'flex', gap: 8, marginTop: 18 }}>
          <button type="button" onClick={onFechar}
            style={{ flex: 1, padding: 11, borderRadius: 9, cursor: 'pointer', fontWeight: 700,
              border: '1.5px solid var(--border)', background: 'transparent', color: 'var(--text)' }}>
            Cancelar
          </button>
          <button type="button" onClick={confirmar} disabled={salvando || !podeSalvar}
            style={{ flex: 1, padding: 11, borderRadius: 9, cursor: salvando ? 'wait' : 'pointer', fontWeight: 800,
              border: 'none', background: 'var(--primary)', color: '#fff', opacity: salvando || !podeSalvar ? 0.6 : 1 }}>
            {salvando ? 'Salvando...' : 'Confirmar'}
          </button>
        </div>
      </div>
    </div>
  )
}

// Desconto no pedido de delivery. "Tirar a taxa" é o caso do cliente fixo; o
// campo livre serve pra qualquer outro valor. Digitar 0 desfaz o desconto.
function ModalDesconto({ pedido, onFechar, onSalvar }) {
  useVoltarFecha(true, onFechar) // botão voltar do celular fecha esta janela
  const [valor, setValor] = useState(Number(pedido?.desconto) > 0 ? paraTxt(Number(pedido.desconto)) : '')
  const [salvando, setSalvando] = useState(false)
  if (!pedido) return null
  const descAtual = Number(pedido.desconto || 0)
  const base = Math.round((Number(pedido.total || 0) + descAtual) * 100) / 100   // total sem desconto
  const taxa = Number(pedido.taxa_entrega || 0)
  const v = valor === '' ? 0 : paraNum(valor)
  const ok = Number.isFinite(v) && v >= 0 && v < base
  const novoTotal = ok ? Math.round((base - v) * 100) / 100 : null
  async function confirmar() {
    if (!ok) return
    setSalvando(true)
    await onSalvar(pedido, v, novoTotal)
    setSalvando(false)
  }
  return (
    <div className="pp-modal-overlay" onClick={onFechar} style={{ zIndex: 220 }}>
      <div className="pp-modal" onClick={e => e.stopPropagation()}>
        <p className="pp-modal-titulo">Desconto no #{pedido.numero_pedido ?? String(pedido.id).slice(-4).toUpperCase()}</p>
        <p style={{ fontSize: 13, color: 'var(--text-muted)', margin: '2px 0 12px' }}>
          Total sem desconto <strong>{fmt(base)}</strong>{taxa > 0 && <> &middot; taxa de entrega {fmt(taxa)}</>}
        </p>
        {taxa > 0 && (
          <button type="button" onClick={() => setValor(paraTxt(taxa))}
            style={{ width: '100%', padding: '11px 14px', borderRadius: 10, cursor: 'pointer', textAlign: 'left',
              fontSize: 14, fontWeight: 700, marginBottom: 10,
              border: `1.5px solid ${Math.abs(v - taxa) < 0.005 ? 'var(--primary)' : 'var(--border)'}`,
              background: Math.abs(v - taxa) < 0.005 ? 'var(--primary-bg)' : 'var(--surface)',
              color: Math.abs(v - taxa) < 0.005 ? 'var(--primary)' : 'var(--text)' }}>
            🛵 Tirar a taxa de entrega ({fmt(taxa)})
          </button>
        )}
        <label style={{ fontSize: 13, fontWeight: 700 }}>Valor do desconto (R$)</label>
        <input value={valor} onChange={e => setValor(e.target.value)} placeholder="0,00" inputMode="decimal" autoFocus
          style={{ width: '100%', marginTop: 4, padding: '9px 11px', borderRadius: 8,
            border: `1.5px solid ${ok ? 'var(--border)' : 'var(--danger)'}`,
            background: 'var(--surface)', color: 'var(--text)', fontSize: 15, fontWeight: 700 }} />
        {!ok && <p style={{ fontSize: 12, color: 'var(--danger)', margin: '4px 0 0' }}>O desconto tem que ser menor que o total.</p>}
        {ok && (
          <p style={{ fontSize: 14, margin: '10px 0 0', fontWeight: 800 }}>
            Cliente paga: {fmt(novoTotal)}
          </p>
        )}
        {pedido.forma_pagamento === 'dividido' && (
          <p style={{ fontSize: 12, color: 'var(--text-muted)', margin: '6px 0 0' }}>
            Pagamento dividido: a diferença sai da parte em dinheiro (ou da última parte).
          </p>
        )}
        <div style={{ display: 'flex', gap: 8, marginTop: 18 }}>
          <button type="button" onClick={onFechar}
            style={{ flex: 1, padding: 11, borderRadius: 9, cursor: 'pointer', fontWeight: 700,
              border: '1.5px solid var(--border)', background: 'transparent', color: 'var(--text)' }}>
            Cancelar
          </button>
          <button type="button" onClick={confirmar} disabled={salvando || !ok}
            style={{ flex: 1, padding: 11, borderRadius: 9, cursor: salvando ? 'wait' : 'pointer', fontWeight: 800,
              border: 'none', background: 'var(--primary)', color: '#fff', opacity: salvando || !ok ? 0.6 : 1 }}>
            {salvando ? 'Salvando...' : 'Confirmar'}
          </button>
        </div>
      </div>
    </div>
  )
}

function CardPedido({ pedido, onConfirmar, onRecusar, onExpirado, onAvancar, onEnviarMensagem, onImprimir, onImprimirCelular, onAtribuir, onEditar, entregadores = [], nfceHabilitada = false, onEmitirNfce, nfceEmitindo, onTrocarPagamento, onDesconto }) {
  const itens = Array.isArray(pedido.itens) ? pedido.itens : []
  const pagamento = pedido.forma_pagamento || ''
  const endereco = enderecoCompleto(pedido)
  const hora = new Date(pedido.created_at).toLocaleTimeString('pt-BR', {
    hour: '2-digit',
    minute: '2-digit',
  })
  const tipoEntrega = pedido.tipo_entrega || 'entrega'
  const isRetirada = tipoEntrega === 'retirada'
  // iFood: a confirmação de entrega é feita pelo CÓDIGO DO IFOOD (validado na API
  // do iFood), não pelo nosso código interno. ifood_requer_codigo vem do handshake.
  const isIfood = pedido.origem === 'ifood'
  const precisaCodigoIfood = isIfood && pedido.ifood_requer_codigo
  // Quem leva o pedido. IFOOD = entregador deles vem buscar no balcão (e aí
  // existe código de coleta). MERCHANT = motoboy da própria loja, sem código.
  // Pedido antigo pode não ter o campo — nesse caso segue o fluxo de sempre.
  const entregaDoIfood = isIfood && pedido.ifood_valores?.entregue_por === 'IFOOD'
  // Precisa digitar código? iFood (código do iFood) ou nosso pedido com código gerado.
  const precisaCodigo = precisaCodigoIfood || (!isIfood && !!pedido.codigo_entrega)

  // Estado local para input de código de confirmação (saiu_entrega)
  const [codigoDigitos, setCodigoDigitos] = useState(['', '', '', ''])
  const [erroLocal, setErroLocal] = useState(null)
  const digitRefs = useRef([])
  const [confirmandoEntrega, setConfirmandoEntrega] = useState(false)
  const [verificandoIfood, setVerificandoIfood] = useState(false)
  // Janela "quem saiu com o pedido?" — a mesma do quadro. Entregador e status
  // vão num UPDATE só, pra o aviso do WhatsApp sair com o pedido já tendo dono.
  const [escolhendoMotoboy, setEscolhendoMotoboy] = useState(false)
  async function despacharCom(entregadorId) {
    setEscolhendoMotoboy(false)
    await onAvancar(pedido.id, 'saiu_entrega', entregadorId ? { entregador_id: entregadorId } : {})
  }

  function handleDigitChange(i, v) {
    const digit = v.replace(/\D/g, '').slice(-1)
    const novos = [...codigoDigitos]
    novos[i] = digit
    setCodigoDigitos(novos)
    setErroLocal(null)
    if (digit && i < 3) digitRefs.current[i + 1]?.focus()
  }

  function handleKeyDown(i, e) {
    if (e.key === 'Backspace' && !codigoDigitos[i] && i > 0) {
      const novos = [...codigoDigitos]
      novos[i - 1] = ''
      setCodigoDigitos(novos)
      digitRefs.current[i - 1]?.focus()
    }
  }

  async function handleConfirmarComCodigo() {
    const codigo = codigoDigitos.join('')
    // iFood: valida o código NA API do iFood (não é o nosso código interno).
    if (precisaCodigoIfood) {
      setVerificandoIfood(true); setErroLocal(null)
      try {
        const { data, error } = await supabase.functions.invoke('ifood-integration', {
          body: { acao: 'verify_delivery_code', pedido_id: pedido.id, codigo },
        })
        if (error || !data?.valid) {
          setErroLocal('Código do iFood inválido. Confira com o cliente.')
          setCodigoDigitos(['', '', '', ''])
          digitRefs.current[0]?.focus()
          return
        }
        // iFood aceitou — o backend já concluiu; atualiza o quadro.
        onAvancar(pedido.id, 'entregue')
      } catch {
        setErroLocal('Erro ao validar no iFood. Tente de novo.')
      } finally {
        setVerificandoIfood(false)
      }
      return
    }
    // Fluxo normal (nosso código de 4 dígitos)
    if (pedido.codigo_entrega && codigo !== String(pedido.codigo_entrega).trim()) {
      setErroLocal('Código incorreto.')
      setCodigoDigitos(['', '', '', ''])
      digitRefs.current[0]?.focus()
      return
    }
    onAvancar(pedido.id, 'entregue')
  }

  // urgencia afeta a borda esquerda (só faz sentido para aguardando)
  // ATENÇÃO: getUrgencia retorna 'ok' | 'atencao' | 'critico' — o CSS usa as mesmas strings
  const urgenciaAtual = pedido.status === 'aguardando'
    ? getUrgencia(getTempoRestante(inicioDoAceite(pedido), null))
    : 'ok'

  const badgeSt = BADGE_STATUS_COR[pedido.status] ?? BADGE_STATUS_COR.aguardando
  const origemCfg = ORIGEM_CONFIG[pedido.origem] ?? ORIGEM_CONFIG.cardapio

  return (
    <div className={`pp-card urgencia-${urgenciaAtual}`} style={{ borderTop: `3px solid ${origemCfg.borda}` }}>
      {/* Header */}
      <div className="pp-card-header">
        <div className="pp-card-header-left">
          {/* Nos pedidos do iFood, o número do iFood é o principal (grande);
              o nosso número interno fica pequeno ao lado. */}
          {pedido.origem === 'ifood' && pedido.ifood_display_id ? (
            <span style={{ display: 'inline-flex', alignItems: 'baseline', gap: 6 }}>
              <span className="pp-numero" style={{ color: '#ea1d2c' }}>iFood #{pedido.ifood_display_id}</span>
              <span style={{ fontSize: 11, fontWeight: 600, color: 'var(--text-muted)' }}>#{pedido.numero_pedido ?? ''}</span>
            </span>
          ) : (
            <span className="pp-numero">#{pedido.numero_pedido ?? pedido.id.slice(-4).toUpperCase()}</span>
          )}
          {/* Loja do iFood: a empresa pode ter mais de uma lá, e quem está na
              cozinha precisa saber de qual marca é o pedido. */}
          {pedido.origem === 'ifood' && pedido.ifood_valores?.loja && (
            <span style={{
              background: 'rgba(234,29,44,.12)', color: '#ea1d2c', fontSize: 10,
              fontWeight: 700, padding: '2px 7px', borderRadius: 999,
            }}>{pedido.ifood_valores.loja}</span>
          )}
          {/* Badge de origem */}
          <span style={{
            background: origemCfg.bg,
            color: origemCfg.color,
            fontSize: 10,
            fontWeight: 700,
            padding: '2px 7px',
            borderRadius: 20,
            letterSpacing: '0.03em',
            flexShrink: 0,
          }}>
            {origemCfg.label}
          </span>
          {/* Badge de status para pedidos não-aguardando */}
          {pedido.status !== 'aguardando' && (
            <span
              className="pp-status-badge"
              style={{ background: badgeSt.bg, color: badgeSt.color }}
            >
              {LABEL_STATUS[pedido.status] ?? pedido.status}
            </span>
          )}
        </div>
        <div className="pp-card-header-right">
          {/* Badge tipo entrega */}
          <span className={`pp-tipo-badge ${isRetirada ? 'retirada' : 'entrega'}`}>
            {isRetirada ? 'Retirada' : 'Entrega'}
          </span>
          <span className="pp-hora">{hora}</span>
          {/* Imprimir cupom */}
          <button
            type="button"
            title="Imprimir cupom"
            aria-label="Imprimir cupom"
            onClick={() => onImprimir(pedido)}
            style={{
              background: 'none', border: 'none', cursor: 'pointer', padding: 2,
              display: 'flex', alignItems: 'center', color: 'var(--text-muted)',
            }}
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <polyline points="6 9 6 2 18 2 18 9"/>
              <path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/>
              <rect x="6" y="14" width="12" height="8"/>
            </svg>
          </button>
          {/* Impressora do CELULAR (Bluetooth) — caminho separado, isolado */}
          {onImprimirCelular && (
            <button
              type="button"
              title="Imprimir na impressora do celular (Bluetooth)"
              aria-label="Imprimir na impressora do celular (Bluetooth)"
              onClick={() => onImprimirCelular(pedido)}
              style={{
                background: 'none', border: 'none', cursor: 'pointer', padding: 2,
                display: 'flex', alignItems: 'center', color: '#2563eb',
              }}
            >
              📱🖨️
            </button>
          )}
          {/* Emitir NFC-e — só aparece se a loja habilitou a nota fiscal */}
          {nfceHabilitada && onEmitirNfce && (
            <button
              type="button"
              title="Emitir NFC-e deste pedido"
              aria-label="Emitir NFC-e"
              disabled={nfceEmitindo === pedido.id}
              onClick={() => onEmitirNfce(pedido)}
              style={{
                background: 'none', border: '1px solid var(--border)', borderRadius: 6,
                cursor: nfceEmitindo === pedido.id ? 'wait' : 'pointer', padding: '2px 6px',
                display: 'flex', alignItems: 'center', gap: 4,
                color: 'var(--primary)', fontSize: 11, fontWeight: 700,
                opacity: nfceEmitindo === pedido.id ? 0.6 : 1,
              }}
            >
              🧾 {nfceEmitindo === pedido.id ? '...' : 'NFC-e'}
            </button>
          )}
        </div>
      </div>

      {/* Timer — só para pedidos aguardando, e só depois da hora combinada */}
      {pedido.status === 'aguardando' && pagoOnline(pedido) && <AvisoPagoEsperando />}
      {pedido.status === 'aguardando' && !pagoOnline(pedido) && !agendadoAindaVai(pedido) && (
        <TimerRegressivo
          createdAt={inicioDoAceite(pedido)}
          aguardandoDesde={null}
          onExpirado={() => onExpirado(pedido.id)}
        />
      )}

      {/* Cliente */}
      <div className="pp-cliente">
        <span className="pp-cliente-nome">{pedido.cliente_nome || '—'}</span>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          {pedido.cliente_telefone && (
            <a href={`tel:${pedido.cliente_telefone}`} className="pp-cliente-tel">
              {pedido.cliente_telefone}
            </a>
          )}
          {pedido.cliente_telefone && (
            <button
              type="button"
              title="Enviar mensagem pelo WhatsApp"
              onClick={() => onEnviarMensagem(pedido)}
              style={{
                background: 'none', border: 'none', cursor: 'pointer',
                padding: 2, display: 'flex', alignItems: 'center',
                color: '#25d366',
              }}
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <path d="M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347z"/>
                <path d="M12 0C5.373 0 0 5.373 0 12c0 2.124.558 4.118 1.533 5.845L.057 23.899l6.199-1.476A11.954 11.954 0 0 0 12 24c6.627 0 12-5.373 12-12S18.627 0 12 0zm0 21.818a9.814 9.814 0 0 1-5.002-1.368l-.359-.214-3.68.875.938-3.577-.234-.369A9.818 9.818 0 0 1 2.182 12C2.182 6.579 6.579 2.182 12 2.182S21.818 6.579 21.818 12 17.421 21.818 12 21.818z"/>
              </svg>
            </button>
          )}
        </div>
      </div>

      {/* Endereco — só para entrega */}
      {!isRetirada && endereco && (
        <div className="pp-endereco">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"/>
            <circle cx="12" cy="10" r="3"/>
          </svg>
          {endereco}
        </div>
      )}
      {isRetirada && (
        <div className="pp-endereco" style={{ color: 'var(--text-muted)', fontStyle: 'italic' }}>
          Cliente vai retirar na loja
        </div>
      )}

      {/* Itens */}
      {itens.length > 0 && (
        <ul className="pp-itens">
          {itens.map((item, i) => {
            const qtd = item.qtd ?? item.quantidade ?? 1
            const sub = item.subtotal != null
              ? Number(item.subtotal)
              : qtd * Number(item.preco ?? item.preco_unitario ?? 0)
            const { nome: nomeItem, complementos } = separarItem(item)
            return (
              <li key={i} style={{ display: 'block' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'baseline' }}>
                  <span><strong style={{ marginRight: 5 }}>{qtd}</strong>{nomeItem}</span>
                  <span style={{ whiteSpace: 'nowrap' }}>{fmt(sub)}</span>
                </div>
                {complementos.length > 0 && (
                  <div style={{ paddingLeft: 18, marginTop: 3, marginBottom: 4 }}>
                    {complementos.map((c, j) => (
                      <div key={j} style={{ fontSize: 12.5, color: 'var(--text-muted)', lineHeight: 1.5,
                        display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                        <span>{Number(c.qtdTotal ?? 1)} {c.nome ?? c}</span>
                        {Number(c.preco) > 0 && (
                          <span style={{ whiteSpace: 'nowrap', fontWeight: 600 }}>
                            + {fmt(Number(c.preco) * Number(c.qtdTotal ?? 1))}
                          </span>
                        )}
                      </div>
                    ))}
                  </div>
                )}
                {item.observacao && (
                  <div style={{ paddingLeft: 18, fontSize: 12, color: 'var(--text-muted)', fontStyle: 'italic' }}>
                    obs: {item.observacao}
                  </div>
                )}
              </li>
            )
          })}
        </ul>
      )}

      {/* Totais */}
      <div className="pp-totais">
        {pedido.origem === 'ifood' && pedido.ifood_valores ? (() => {
          const v = pedido.ifood_valores
          const subComTaxa = Number(v.itens || 0) + Number(v.taxa || 0)
          const aLojaRecebe = Number(v.pago || 0) + Number(v.incentivo_ifood || 0)
          // Cobrar na entrega quando NÃO é pré-pago (débito/crédito/dinheiro "via loja")
          const cobrar = !(pagamento === 'online' || (pagamento === 'pix' && (pedido.pix_status === 'pago' || pedido.mp_payment_status === 'approved')))
          return (
            <>
              <div className="pp-totais-row"><span>Itens</span><span>{fmt(v.itens)}</span></div>
              {!isRetirada && <div className="pp-totais-row"><span>Taxa de entrega</span><span>{fmt(v.taxa)}</span></div>}
              <div className="pp-totais-row"><span>Subtotal</span><span>{fmt(subComTaxa)}</span></div>
              {Number(v.incentivo_loja) > 0 && (
                <div className="pp-totais-row"><span>Desconto da loja</span><span>− {fmt(v.incentivo_loja)}</span></div>
              )}
              <div className="pp-totais-total" style={{ color: '#16a34a' }}><span>💰 A loja recebe</span><span>{fmt(aLojaRecebe)}</span></div>
              <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 4 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between' }}><span>• Cliente {cobrar ? 'paga na entrega' : 'pagou (via iFood)'}</span><span>{fmt(v.pago)}</span></div>
                {Number(v.incentivo_ifood) > 0 && (
                  <div style={{ display: 'flex', justifyContent: 'space-between', color: '#16a34a', fontWeight: 700 }}><span>• Incentivo iFood (iFood repassa)</span><span>+ {fmt(v.incentivo_ifood)}</span></div>
                )}
              </div>
              {cobrar ? (
                <div style={{ fontSize: 12.5, fontWeight: 800, color: '#b45309', marginTop: 6 }}>
                  💵 Cobrar {fmt(v.pago)} do cliente na entrega ({pagamento || 'via loja'})
                </div>
              ) : (
                <div style={{ fontSize: 12, fontWeight: 700, color: '#16a34a', marginTop: 6 }}>
                  ✓ Pago via iFood — não precisa cobrar na entrega
                </div>
              )}
            </>
          )
        })() : (
          <>
            {pedido.subtotal != null && (
              <div className="pp-totais-row">
                <span>Subtotal</span>
                <span>{fmt(pedido.subtotal)}</span>
              </div>
            )}
            {!isRetirada && pedido.taxa_entrega != null && (
              <div className="pp-totais-row">
                <span>Taxa de entrega</span>
                <span>{fmt(pedido.taxa_entrega)}</span>
              </div>
            )}
            {/* Taxa do cartão repassada (mig 0223). Sem a linha, o total não
                fecha com subtotal + entrega e parece erro de conta. */}
            {Number(pedido.acrescimo || 0) > 0 && (
              <div className="pp-totais-row">
                <span>💳 Taxa do cartão</span>
                <span>{fmt(pedido.acrescimo)}</span>
              </div>
            )}
            {/* Cashback (mig 0178): sem esta linha o card mostrava subtotal de
                R$ 68 e total de R$ 28, e a loja não tinha como saber por quê —
                parecia erro de conta ou pedido adulterado. */}
            {Number(pedido.cashback_usado || 0) > 0 && (
              <div className="pp-totais-row" style={{ color: '#16a34a' }}>
                <span>🎟️ Cashback do cliente</span>
                <span>− {fmt(pedido.cashback_usado)}</span>
              </div>
            )}
            {Number(pedido.desconto || 0) > 0 && (
              <div className="pp-totais-row" style={{ color: '#16a34a' }}>
                <span>🏷️ Desconto</span>
                <span>− {fmt(pedido.desconto)}</span>
              </div>
            )}
            <div className="pp-totais-total">
              <span>Total</span>
              <span>{fmt(pedido.total)}</span>
            </div>
          </>
        )}
      </div>

      {/* Avaliação do cliente (pós-entrega) */}
      {pedido.avaliacao_nota && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, margin: '6px 0 2px', fontSize: 13, flexWrap: 'wrap' }}>
          <span style={{ color: '#f59e0b', letterSpacing: 1, fontSize: 15 }}>
            {'★'.repeat(pedido.avaliacao_nota)}{'☆'.repeat(5 - pedido.avaliacao_nota)}
          </span>
          {pedido.avaliacao_comentario && (
            <span style={{ color: 'var(--text-muted)', fontStyle: 'italic' }}>“{pedido.avaliacao_comentario}”</span>
          )}
        </div>
      )}

      {/* Tempo de preparo prometido ao cliente */}
      {(pedido.status === 'confirmado' || pedido.status === 'em_preparo') && pedido.pronto_previsto_at && (
        <div style={{
          display: 'flex', alignItems: 'center', gap: 6, margin: '4px 0 2px',
          fontSize: 13, fontWeight: 600, color: '#16a34a',
        }}>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/>
          </svg>
          Pronto por volta de {new Date(pedido.pronto_previsto_at).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}
          {pedido.tempo_preparo_min ? ` (~${pedido.tempo_preparo_min} min)` : ''}
        </div>
      )}

      {/* Entregador — quem aceitou a entrega (o entregador se atribui na tela dele) */}
      {!isRetirada && ['pronto', 'saiu_entrega'].includes(pedido.status) && pedido.entregador_id && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, margin: '6px 0 2px', fontSize: 13 }}>
          <span style={{ color: 'var(--text-muted)' }}>🛵 Entregador:</span>
          <strong style={{ color: 'var(--text)' }}>
            {pedido.entregador_pessoa || entregadores.find(en => en.id === pedido.entregador_id)?.nome || 'Entregador'}
          </strong>
        </div>
      )}

      {/* Pagamento */}
      {ehDividido(pedido) ? (
      <div className="pp-pagamento-row">
        {/* Duas formas (mig 0274): cada parte com a sua etiqueta e o valor.
            O "Cobrar" soma só o que não foi pago antes (PIX online confirmado). */}
        {partesPagamento(pedido).map((x, i) => (
          <span key={i} style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
            <span className={`pp-badge ${x.forma === 'dinheiro' ? 'pp-badge-dinheiro' : (x.forma === 'pix' || x.forma === 'pix_entrega') ? 'pp-badge-pix' : 'pp-badge-outro'}`}>
              {nomeForma(x.forma)} {fmt(x.valor)}
            </span>
            {partePaga(pedido, x) && <span className="pp-badge-pix-pago">PIX pago</span>}
            {trocoALevar(x) > 0 && <span className="pp-troco">Troco para {fmt(x.troco_para)}</span>}
          </span>
        ))}
        {aCobrarNaEntrega(pedido) > 0 && (
          <span className="pp-badge" style={{ background: 'rgba(245,158,11,.15)', color: '#b45309', fontWeight: 800, border: '1px solid #f59e0b' }}>
            💵 Cobrar do cliente · {fmt(aCobrarNaEntrega(pedido))}
          </span>
        )}
        {/* Pedido dividido também precisa de "trocar": a tela de troca já sabe
            desfazer/refazer a divisão, mas o botão só existia no pedido de 1 forma
            (Agv #16, 30/10: dinheiro + Alelo, a loja não achava como corrigir). */}
        {onTrocarPagamento && pedido.status !== 'cancelado' && (
          <button type="button" onClick={() => onTrocarPagamento(pedido)}
            title="O cliente pagou de outro jeito? Corrija aqui"
            style={{ marginLeft: 2, padding: '1px 8px', borderRadius: 20, cursor: 'pointer', fontSize: 11, fontWeight: 800,
              border: '1px solid var(--border)', background: 'var(--surface)', color: 'var(--text-muted)' }}>
            ✏️ trocar
          </button>
        )}
        {onDesconto && pedido.status !== 'cancelado' && !isIfood && (
          <button type="button" onClick={() => onDesconto(pedido)}
            title="Dar desconto neste pedido (ex.: tirar a taxa de entrega)"
            style={{ marginLeft: 2, padding: '1px 8px', borderRadius: 20, cursor: 'pointer', fontSize: 11, fontWeight: 800,
              border: '1px solid var(--border)', background: 'var(--surface)', color: 'var(--text-muted)' }}>
            🏷️ desconto
          </button>
        )}
      </div>
      ) : (
      <div className="pp-pagamento-row">
        {pagamento === 'pix' && (
          <span className="pp-badge pp-badge-pix">Pix</span>
        )}
        {/* PIX na entrega: o cliente transfere na porta, direto pra chave da loja.
            Não tem confirmação automática — por isso nunca vira "PIX pago" aqui. */}
        {pagamento === 'pix_entrega' && (
          <span className="pp-badge pp-badge-pix">Pix na entrega</span>
        )}
        {pagamento === 'pix' && (pedido.pix_status === 'pago' || pedido.mp_payment_status === 'approved') && (
          <span className="pp-badge-pix-pago">
            <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>
            PIX pago
          </span>
        )}
        {pagamento === 'dinheiro' && (
          <span className="pp-badge pp-badge-dinheiro">Dinheiro</span>
        )}
        {pagamento === 'dinheiro' && pedido.troco_para > 0 && (
          <span className="pp-troco">Troco para {fmt(pedido.troco_para)}</span>
        )}
        {pagamento !== 'pix' && pagamento !== 'pix_entrega' && pagamento !== 'dinheiro' && pagamento && (
          <span className="pp-badge pp-badge-outro">{pagamento}</span>
        )}
        {/* Precisa cobrar na entrega? Pré-pago = "online" (iFood app) ou PIX confirmado.
            iFood "via loja" (débito/crédito/dinheiro) o cliente paga na entrega. */}
        {!(pagamento === 'online' || (pagamento === 'pix' && (pedido.pix_status === 'pago' || pedido.mp_payment_status === 'approved'))) && (
          <span className="pp-badge" style={{ background: 'rgba(245,158,11,.15)', color: '#b45309', fontWeight: 800, border: '1px solid #f59e0b' }}>
            💵 Cobrar do cliente · {fmt(pedido.total)}
          </span>
        )}
        {/* O CLIENTE TROCA DE IDEIA NA PORTA (24/10/2026)
            Escolhe PIX no site e paga em dinheiro na entrega. Só o pedido de
            BALCÃO tinha "Editar"; nos de delivery não havia como corrigir, e o
            caixa fechava errado todo dia. Pré-pago (iFood online, PIX já
            confirmado) fica de fora: ali o dinheiro passou por outro caminho e
            mexer só bagunçaria a conciliação. */}
        {onTrocarPagamento && pedido.status !== 'cancelado'
          && !(pagamento === 'online' || (pagamento === 'pix' && (pedido.pix_status === 'pago' || pedido.mp_payment_status === 'approved'))) && (
          <button type="button" onClick={() => onTrocarPagamento(pedido)}
            title="O cliente pagou de outro jeito? Corrija aqui"
            style={{ marginLeft: 2, padding: '1px 8px', borderRadius: 20, cursor: 'pointer', fontSize: 11, fontWeight: 800,
              border: '1px solid var(--border)', background: 'var(--surface)', color: 'var(--text-muted)' }}>
            ✏️ trocar
          </button>
        )}
        {/* Desconto no pedido (Agv, 03/11/2026): cliente fixo que pede pelo link
            e não paga a taxa de entrega. Só muda o que o cliente paga; a taxa do
            motoboy continua a mesma. Pré-pago fica de fora (o dinheiro já passou). */}
        {onDesconto && pedido.status !== 'cancelado' && !isIfood
          && !(pagamento === 'online' || (pagamento === 'pix' && (pedido.pix_status === 'pago' || pedido.mp_payment_status === 'approved'))) && (
          <button type="button" onClick={() => onDesconto(pedido)}
            title="Dar desconto neste pedido (ex.: tirar a taxa de entrega)"
            style={{ marginLeft: 2, padding: '1px 8px', borderRadius: 20, cursor: 'pointer', fontSize: 11, fontWeight: 800,
              border: '1px solid var(--border)', background: 'var(--surface)', color: 'var(--text-muted)' }}>
            🏷️ desconto
          </button>
        )}
      </div>
      )}

      {/* Observacoes */}
      {pedido.observacoes && (
        <div className="pp-obs">
          <span className="pp-obs-label">Obs:</span>
          {pedido.observacoes}
        </div>
      )}

      {/* Onde está o motoqueiro do iFood (só na entrega deles) */}
      {entregaDoIfood && <MotoboyIfood pedido={pedido} />}

      {/* Acoes por status */}
      <div className="pp-acoes">
        {/* Passo 1: aceitar */}
        {pedido.status === 'aguardando' && (
          <>
            <button type="button" className="pp-btn pp-btn-confirmar" onClick={() => onConfirmar(pedido.id)}>
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>
              Confirmar
            </button>
            <button type="button" className="pp-btn pp-btn-recusar" onClick={() => onRecusar(pedido)} title="Recusar pedido">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
              Recusar
            </button>
          </>
        )}

        {/* Balcão (PDV): venda feita pelo vendedor — finaliza direto, sem código de entrega */}
        {pedido.origem === 'balcao' && (pedido.status === 'confirmado' || pedido.status === 'em_preparo' || pedido.status === 'saiu_entrega') && (
          <>
            <button
              type="button"
              className="pp-btn pp-btn-avancar"
              style={{ width: '100%', background: '#16a34a', borderColor: '#16a34a' }}
              onClick={() => onAvancar(pedido.id, 'entregue')}
            >
              Finalizar venda
            </button>
            <div style={{ display: 'flex', gap: 8, marginTop: 8, width: '100%' }}>
              <button type="button" onClick={() => onEditar?.(pedido)}
                style={{ flex: 1, padding: '8px', borderRadius: 8, cursor: 'pointer',
                  border: '1.5px solid var(--border)', background: 'var(--surface)', color: 'var(--text)', fontWeight: 700, fontSize: 13 }}>
                ✏️ Editar
              </button>
              <button type="button" onClick={() => onRecusar(pedido)}
                style={{ flex: 1, padding: '8px', borderRadius: 8, cursor: 'pointer',
                  background: 'transparent', border: '1.5px solid rgba(239,68,68,.5)', color: '#ef4444', fontWeight: 700, fontSize: 13 }}>
                Cancelar
              </button>
            </div>
          </>
        )}

        {/* Passo 2: preparando → marcar pronto (libera para os entregadores) */}
        {pedido.origem !== 'balcao' && (pedido.status === 'confirmado' || pedido.status === 'em_preparo') && (
          <button type="button" className="pp-btn pp-btn-avancar"
            onClick={() => onAvancar(pedido.id, isRetirada ? 'saiu_entrega' : 'pronto')}>
            {isRetirada ? 'Pronto para retirada' : 'Marcar pronto p/ entrega'}
          </button>
        )}

        {/* Passo 2b: pronto — aguardando um entregador aceitar (com fallback manual) */}
        {pedido.origem !== 'balcao' && !isRetirada && pedido.status === 'pronto' && (
          <div style={{ width: '100%' }}>
            <p style={{ textAlign: 'center', fontSize: 13, fontWeight: 600, margin: '0 0 10px', color: pedido.entregador_id ? '#16a34a' : '#a16207' }}>
              {pedido.entregador_id ? '🛵 Entregador a caminho'
                : entregaDoIfood
                  ? (ETAPA_MOTOBOY[pedido.ifood_entregador_etapa]
                      ? `⏳ Pronto · ${ETAPA_MOTOBOY[pedido.ifood_entregador_etapa].txt.toLowerCase()}`
                      : '⏳ Pronto · aguardando o entregador do iFood buscar')
                : '✅ Pronto · aguardando um entregador aceitar'}
            </p>
            {/* Entrega do iFood: a sacola sai no balcão, com o entregador deles.
                Não tem motoboy nosso pra escolher — tem código pra conferir.
                O próprio botão de entregar vive dentro desse componente, porque
                quem decide se libera é o que está (ou não está) digitado. */}
            {entregaDoIfood && (
              <CodigoColetaIfood pedido={pedido} onLiberar={() => onAvancar(pedido.id, 'saiu_entrega')} />
            )}
            {/* Escolher o entregador no seletor NÃO despachava: gravava o
                motoqueiro e o pedido continuava em "Pronto", calado. Agora o
                botão é um só e pergunta quem levou — mesma janela do quadro. */}
            {!pedido.entregador_id && !entregaDoIfood && (
              <>
                <button type="button" className="pp-btn pp-btn-avancar"
                  onClick={() => setEscolhendoMotoboy(true)} style={{ width: '100%' }}>
                  🛵 Despachar
                </button>
              </>
            )}
            {/* Já conferiu a coleta antes? Então só falta baixar a sacola. */}
            {entregaDoIfood && pedido.ifood_coleta_validada_at && (
              <button type="button" className="pp-btn pp-btn-avancar"
                onClick={() => onAvancar(pedido.id, 'saiu_entrega')} style={{ width: '100%' }}>
                🛵 Entreguei ao entregador
              </button>
            )}
          </div>
        )}

        {/* Passo 3: saiu → primeiro mostra status, depois confirma com código */}
        {pedido.origem !== 'balcao' && pedido.status === 'saiu_entrega' && (
          <div style={{ width: '100%' }}>
            {!confirmandoEntrega ? (
              <>
                {/* Despachado sem motoboy (ex.: pedido do iFood) → o gestor pode
                    atrelar um entregador, e o pedido passa a aparecer no app dele */}
                {!isRetirada && (
                  <SeletorEntregador entregadores={entregadores} onAtribuir={onAtribuir} pedidoId={pedido.id} />
                )}
                <p style={{ textAlign: 'center', color: '#a78bfa', fontSize: 13, fontWeight: 600, margin: '0 0 10px' }}>
                  🛵 {pedido.entregador_id ? 'Pedido com o entregador' : 'Saiu para entrega (sem motoboy atribuído)'}
                </p>
                <button
                  type="button"
                  className="pp-btn pp-btn-avancar"
                  onClick={() => {
                    // Sem código exigido (ex.: iFood sem handshake) → conclui direto.
                    if (!precisaCodigo) { onAvancar(pedido.id, 'entregue'); return }
                    setConfirmandoEntrega(true); setTimeout(() => digitRefs.current[0]?.focus(), 80)
                  }}
                  style={{ width: '100%', background: '#7c3aed', borderColor: '#7c3aed' }}
                >
                  Confirmar entrega
                </button>
              </>
            ) : (
              <>
                <p style={{ fontSize: 12, color: 'var(--text-muted)', textAlign: 'center', margin: '0 0 8px' }}>
                  {precisaCodigoIfood
                    ? 'Peça o código de confirmação do iFood ao cliente:'
                    : 'Peça o código de 4 dígitos ao cliente:'}
                </p>
                <div style={{ display: 'flex', gap: 8, justifyContent: 'center', margin: '4px 0 10px' }}>
                  {[0, 1, 2, 3].map(i => (
                    <input
                      key={i}
                      ref={el => { digitRefs.current[i] = el }}
                      type="text"
                      inputMode="numeric"
                      maxLength={1}
                      value={codigoDigitos[i]}
                      onChange={e => handleDigitChange(i, e.target.value)}
                      onKeyDown={e => handleKeyDown(i, e)}
                      style={{
                        width: 52, height: 58, textAlign: 'center',
                        fontSize: 24, fontWeight: 800, borderRadius: 10,
                        border: `2px solid ${erroLocal ? '#ef4444' : '#444'}`,
                        background: '#0f0f1a', color: '#fff', outline: 'none',
                      }}
                    />
                  ))}
                </div>
                {erroLocal && (
                  <p style={{ color: '#ef4444', fontSize: 12, textAlign: 'center', margin: '0 0 8px' }}>
                    {erroLocal}
                  </p>
                )}
                <div style={{ display: 'flex', gap: 8 }}>
                  <button
                    type="button"
                    className="pp-btn pp-btn-recusar"
                    onClick={() => { setConfirmandoEntrega(false); setCodigoDigitos(['','','','']); setErroLocal(null) }}
                    style={{ flex: '0 0 auto' }}
                  >
                    Voltar
                  </button>
                  <button
                    type="button"
                    className="pp-btn pp-btn-avancar"
                    onClick={handleConfirmarComCodigo}
                    disabled={codigoDigitos.some(d => d === '') || verificandoIfood}
                    style={{ flex: 1 }}
                  >
                    {verificandoIfood ? 'Validando no iFood...' : 'Confirmar entrega'}
                  </button>
                </div>
              </>
            )}
          </div>
        )}

        {/* Concluído: o gestor pode atribuir/trocar o entregador (ex.: a moto de
            um quebrou e outro levou), pra o histórico refletir quem entregou.
            Vale pra QUALQUER origem que tenha saído pra entrega — venda de balcão
            com entrega também vai de moto e conta no acerto do motoboy. Só some
            na retirada, onde não existe entregador. */}
        {!isRetirada && pedido.status === 'entregue' && (
          <div style={{ width: '100%' }}>
            <p style={{ textAlign: 'center', fontSize: 13, fontWeight: 600, margin: '0 0 8px', color: '#16a34a' }}>
              {(() => {
                const en = entregadores.find(e => e.id === pedido.entregador_id)
                return en ? `🛵 Entregue por: ${en.nome}` : '🛵 Entregue (sem motoboy atribuído)'
              })()}
            </p>
            <SeletorEntregador entregadores={entregadores} onAtribuir={onAtribuir} pedidoId={pedido.id} />
          </div>
        )}

        {/* Cancelar um pedido JÁ aceito (faltou produto, cliente desistiu, etc.).
            Não aparece no balcão (venda própria) nem em quem ainda está "A aceitar"
            (esse usa o botão Recusar acima). */}
        {/* Pedido NOSSO (não é do iFood) também pode ser cancelado depois de entregue:
            a loja lança errado, o cliente desiste, e antes ficava preso sem saída. */}
        {((pedido.origem !== 'balcao' && ['confirmado', 'em_preparo', 'pronto', 'saiu_entrega'].includes(pedido.status))
          || (pedido.status === 'entregue' && !pedido.ifood_order_id)) && (
          <button
            type="button"
            onClick={() => onRecusar(pedido)}
            style={{
              width: '100%', marginTop: 8, padding: '8px', borderRadius: 8,
              background: 'transparent', border: '1.5px solid rgba(239,68,68,.5)',
              color: '#ef4444', fontWeight: 700, fontSize: 13, cursor: 'pointer',
            }}
          >
            Cancelar pedido
          </button>
        )}
      </div>
      {escolhendoMotoboy && (
        <ModalEscolherMotoboy pedido={pedido} entregadores={entregadores}
          onEscolher={despacharCom} onCancelar={() => setEscolhendoMotoboy(false)} />
      )}
    </div>
  )
}

// ── Empty state ─────────────────────────────────────────────
function EmptyState() {
  return (
    <div className="pp-empty">
      <div className="pp-empty-icon">
        <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M9 5H7a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-2"/>
          <rect x="9" y="3" width="6" height="4" rx="1"/>
          <line x1="9" y1="12" x2="15" y2="12"/>
          <line x1="9" y1="16" x2="13" y2="16"/>
        </svg>
      </div>
      <h2 className="pp-empty-titulo">Nenhum pedido ativo</h2>
      <p className="pp-empty-sub">
        Novos pedidos aparecerao aqui instantaneamente. Deixe essa aba aberta.
      </p>
      <div className="pp-empty-dot" aria-hidden="true" />
    </div>
  )
}

// ── Skeleton de loading ─────────────────────────────────────
function SkeletonGrid() {
  return (
    <div className="pp-grid">
      {[1, 2, 3].map(i => (
        <div key={i} className="pp-card pp-card-skeleton">
          <div className="pp-skel-row" style={{ width: '45%', marginBottom: 14 }} />
          <div className="pp-skel-row" style={{ width: '100%', height: 56, marginBottom: 12 }} />
          <div className="pp-skel-row" style={{ width: '70%', marginBottom: 8 }} />
          <div className="pp-skel-row" style={{ width: '55%', marginBottom: 8 }} />
          <div className="pp-skel-row" style={{ width: '35%' }} />
        </div>
      ))}
    </div>
  )
}

// ── Config de som (lida do localStorage para respeitar config.somAtivo) ───
// O painel não tem um painel de config próprio aqui, mas respeitamos
// a chave "painelConfig" caso exista — senão, som ligado por padrão.
function somAtivoConfig() {
  try {
    const raw = localStorage.getItem('painelConfig')
    if (!raw) return true
    const cfg = JSON.parse(raw)
    return cfg.somAtivo !== false
  } catch {
    return true
  }
}

// ── Verifica se a loja deveria estar aberta pelo horário ────
// Prioriza a GRADE SEMANAL nova (horarios_funcionamento); só cai no horário único
// legado (horario_abertura/fechamento) se não houver grade.
// `excecoes` traz os feriados/folgas marcados (mig 0142) — é o que faz a loja
// fechar sozinha no feriado, e continuar abrindo no feriado que ela não folga.
function lojaAbertaPorHorario(emp, excecoes = {}) {
  if (Array.isArray(emp?.horarios_funcionamento) && emp.horarios_funcionamento.length === 7) {
    return abertaAgora({ grade: emp.horarios_funcionamento, excecoes, fechaFeriado: !!emp?.feriados_fecha })
  }
  // Fallback: horário único legado
  if (!emp?.horario_abertura || !emp?.horario_fechamento) return true
  const horaBR = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Fortaleza' }))
  const minuto = horaBR.getHours() * 60 + horaBR.getMinutes()
  const [aH, aM] = emp.horario_abertura.slice(0, 5).split(':').map(Number)
  const [fH, fM] = emp.horario_fechamento.slice(0, 5).split(':').map(Number)
  return minuto >= aH * 60 + aM && minuto < fH * 60 + fM
}
function horarioHojeTexto(emp, excecoes = {}) {
  if (Array.isArray(emp?.horarios_funcionamento) && emp.horarios_funcionamento.length === 7) {
    const hoje = comoFicaNoDia(hojeBR(), {
      grade: emp.horarios_funcionamento, excecoes, fechaFeriado: !!emp?.feriados_fecha,
    })
    if (hoje.aberto && hoje.periodos.length) {
      return hoje.periodos.map(p => `${String(p.i).slice(0, 5)} às ${String(p.f).slice(0, 5)}`).join(' e ')
    }
    return hoje.motivo ? `fechado hoje (${hoje.motivo})` : 'fechado hoje'
  }
  const ab = emp?.horario_abertura?.slice(0, 5), fe = emp?.horario_fechamento?.slice(0, 5)
  return (ab && fe) ? `${ab} às ${fe}` : ''
}

// ── Toggle reutilizável (liga/desliga) ─────────────────────
// ── Impressora FWC: configuração DENTRO do gestor ────────────────────────────
// O app FWC roda no PC e expõe uma API local (localhost:9110). Aqui o gestor
// fala com ela pra logar, escolher loja/impressora e imprimir teste — tudo sem
// abrir o localhost. Se o app não estiver aberto, mostra o botão de baixar.
const FWC_EXE_URL = 'https://ycytrsqdvrviihkqfvno.supabase.co/storage/v1/object/public/downloads/ImpressoraFWC.exe'

function ImpressoraFWCPanel({ empresaId }) {
  const [online, setOnline] = useState(null) // null=checando | true | false
  const [st, setSt] = useState(null)
  const [email, setEmail] = useState('')
  const [senha, setSenha] = useState('')
  const [busy, setBusy] = useState(false)
  const [erro, setErro] = useState('')
  const [adotando, setAdotando] = useState(false)
  const [nomeManual, setNomeManual] = useState('')
  const [atzMsg, setAtzMsg] = useState('')      // mensagem do botão "Atualizar agora"
  const [atzBusy, setAtzBusy] = useState(false)
  const [motivo, setMotivo] = useState('')      // por que não chegou no app (em português)
  const adotouRef = useRef(false)
  // Permissão "rede local" do Chrome novo (150+). O gestor é https e o app é
  // http://localhost: sem essa permissão o navegador SEGURA a chamada até estourar
  // o tempo, e o card jurava que o app estava fechado. Foi o que travou duas lojas.
  const [permLocal, setPermLocal] = useState(null) // 'granted' | 'prompt' | 'denied' | null (Chrome antigo)
  useEffect(() => {
    let vivo = true
    navigator.permissions?.query?.({ name: 'local-network-access' })
      .then(p => { if (vivo) setPermLocal(p.state) })
      .catch(() => { /* Chrome antigo: não existe essa permissão, segue a vida */ })
    return () => { vivo = false }
  }, [])

  const chamar = useCallback(async (path, opts) => {
    const r = await fwcFetch('/api' + path, { timeout: 8000, ...opts })
    return await r.json().catch(() => ({}))
  }, [])

  const carregar = useCallback(async () => {
    try { const s = await chamar('/status'); setSt(s); setOnline(true); setMotivo('') }
    catch (e) { setOnline(false); setMotivo(explicaErroFwc(e)) }
  }, [chamar])

  useEffect(() => { carregar(); const id = setInterval(carregar, 5000); return () => clearInterval(id) }, [carregar])

  // Reconhece a conta do gestor sozinho: se o app está aberto mas SEM login,
  // entrega a sessão do gestor pro app (1x por abertura do painel). Sem digitar.
  useEffect(() => {
    if (online !== true || !st || st.logado || adotouRef.current) return
    adotouRef.current = true
    ;(async () => {
      setAdotando(true)
      try {
        const { data } = await supabase.auth.getSession()
        const s = data?.session
        if (s?.access_token && s?.refresh_token) {
          await chamar('/adotar-sessao', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ access_token: s.access_token, refresh_token: s.refresh_token, empresa_id: empresaId || undefined }),
          })
          await carregar()
        }
      } catch (e) { /* cai no login manual */ }
      finally { setAdotando(false) }
    })()
  }, [online, st, empresaId, chamar, carregar])

  const acao = async (path, corpo) => {
    setBusy(true); setErro('')
    try {
      const j = await chamar(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(corpo || {}) })
      if (j && j.ok === false) setErro(j.erro || 'Não deu certo.')
      await carregar()
      return j
    } catch (e) { setErro('Não consegui falar com o app. Ele está aberto?'); setOnline(false) }
    finally { setBusy(false) }
  }

  // "Atualizar agora": pede pro app checar/baixar a versão nova na hora. Se ele for
  // baixar, derruba a própria conexão (esperado) — tratamos como sucesso.
  const atualizarAgora = async () => {
    setAtzBusy(true); setAtzMsg('Procurando atualização…'); setErro('')
    try {
      const j = await chamar('/atualizar', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
      if (j?.baixando) setAtzMsg('⬇️ Baixando a versão nova… o app reinicia sozinho em alguns segundos.')
      else if (j?.atualizado) setAtzMsg('✅ Você já está na versão mais nova.')
      else if (j?.atualizando) setAtzMsg('⏳ Já está atualizando…')
      else setAtzMsg('Não consegui verificar agora. Tente de novo em instantes.')
    } catch (e) {
      // conexão caiu = o app começou a baixar e vai reiniciar
      setAtzMsg('⬇️ Atualizando… o app reinicia sozinho em alguns segundos.')
    } finally { setAtzBusy(false); setTimeout(carregar, 8000) }
  }

  // Solução de problema fica FECHADA por padrão. Na esmagadora maioria das vezes
  // é só baixar e abrir; o muro de texto (permissão de rede local, localhost,
  // antivírus) assusta quem só queria clicar num botão.
  const [ajuda, setAjuda] = useState(false)

  // O app é um programa de Windows que só responde em localhost — de um celular
  // ele NUNCA vai ser encontrado. Mostrar "App fechado" em vermelho, botão de
  // baixar .exe e três parágrafos de diagnóstico num celular é puro barulho:
  // ali a impressora certa é a Bluetooth, logo abaixo.
  const ehCelular = aparelhoMovel()

  const inp = { width: '100%', padding: '9px 10px', borderRadius: 8, border: '1px solid var(--border, #2a2a3a)', background: 'var(--bg, #0f0f1a)', color: 'var(--text)', fontSize: 13, boxSizing: 'border-box' }
  const btnRoxo = { padding: '10px 14px', borderRadius: 8, border: 'none', cursor: busy ? 'wait' : 'pointer', background: '#7c3aed', color: '#fff', fontWeight: 800, fontSize: 13, opacity: busy ? .6 : 1 }
  const btnVerde = { ...btnRoxo, background: '#16a34a' }

  // ── Celular: o app não é daqui ──
  if (ehCelular && online !== true) {
    return (
      <div style={{ border: '1px solid var(--border, #2a2a3a)', borderRadius: 10, padding: '11px 13px', fontSize: 12.5, color: 'var(--text-muted)', lineHeight: 1.5 }}>
        🖨️ <b style={{ color: 'var(--text)' }}>Impressora FWC</b> é o app do <b>computador</b> da loja (impressora no cabo).
        No celular, use a <b>impressora Bluetooth</b> aqui embaixo.
      </div>
    )
  }

  // ── App não encontrado (fechado ou não instalado) ──
  if (online === false) {
    return (
      <div style={{ border: '2px solid #7c3aed', borderRadius: 10, padding: 14, display: 'flex', flexDirection: 'column', gap: 8, background: 'rgba(124,58,237,0.07)' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <span style={{ fontSize: 14, fontWeight: 800 }}>🖨️ Impressora FWC</span>
          <span style={{ fontSize: 11, color: '#dc2626', fontWeight: 800 }}>● App fechado</span>
        </div>

        <div style={{ fontSize: 12.5, color: 'var(--text-muted)', lineHeight: 1.5 }}>
          Baixe e <b>abra o arquivo uma vez</b> — ele se <b>instala sozinho</b> e passa a ligar junto com o Windows.
        </div>
        <a href={FWC_EXE_URL} download
          style={{ alignSelf: 'flex-start', background: '#7c3aed', color: '#fff', borderRadius: 8, padding: '10px 16px', fontWeight: 800, fontSize: 13, textDecoration: 'none', marginTop: 2 }}>
          ⬇️ Baixar Impressora FWC (Windows)
        </a>

        <div style={{ display: 'flex', gap: 14, alignItems: 'center', flexWrap: 'wrap', marginTop: 2 }}>
          <button type="button" onClick={carregar} style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--primary, #a78bfa)', fontSize: 12, fontWeight: 700, padding: 0 }}>
            ↻ Já instalei — procurar de novo
          </button>
          <button type="button" onClick={() => setAjuda(v => !v)} style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-muted)', fontSize: 12, fontWeight: 700, padding: 0 }}>
            {ajuda ? '▴ Fechar ajuda' : '▾ Instalei e continua "App fechado"'}
          </button>
        </div>

        {/* Tudo que só serve quando dá errado mora aqui dentro. Aberto o tempo
            todo, virava um muro de texto na frente do único botão que importa. */}
        {ajuda && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8, borderTop: '1px dashed var(--border)', paddingTop: 10, marginTop: 2 }}>
            {/* Chrome 150+ pede permissão pra um site https falar com o localhost. Sem ela
                a chamada fica pendurada e o card jura que o app está fechado — mesmo com o
                app rodando. Como o navegador conta isso ANTES de tentar, vem primeiro. */}
            {(permLocal === 'prompt' || permLocal === 'denied') && (
              <div style={{ border: '1.5px solid #f59e0b', background: 'rgba(245,158,11,.12)', borderRadius: 8, padding: '10px 12px', fontSize: 12.5, lineHeight: 1.5 }}>
                <b>⚠️ Provavelmente é isto.</b> Este Chrome {permLocal === 'denied' ? 'está BLOQUEANDO' : 'não liberou'} o
                acesso do site à <b>rede local</b> — sem isso ele nem chega no app.
                <div style={{ marginTop: 6 }}>
                  Cadeado ao lado do endereço → <b>Configurações do site</b> → <b>Rede local</b> → <b>Permitir</b>. Depois F5.
                </div>
              </div>
            )}
            <div style={{ fontSize: 11.5, color: 'var(--text-muted)', lineHeight: 1.5 }}>
              Se o Windows avisar ao abrir o arquivo, clique em "Mais informações → Executar assim mesmo".
            </div>
            {/* O erro cru ("Failed to fetch") não ajuda ninguém no balcão — aqui sai traduzido. */}
            {motivo && (
              <div style={{ fontSize: 11.5, color: '#f59e0b', fontWeight: 700, lineHeight: 1.45 }}>Motivo: {motivo}</div>
            )}
            {/* Teste direto: separa "o app não está rodando" de "o app roda mas algo bloqueia
                a conexão" (antivírus/firewall). Sem isso o suporte fica no escuro. */}
            <div style={{ fontSize: 11.5, color: 'var(--text-muted)', lineHeight: 1.5 }}>
              Abra este endereço numa aba nova <b>deste PC</b>:{' '}
              <a href="http://localhost:9110/api/status" target="_blank" rel="noreferrer"
                style={{ color: 'var(--primary, #a78bfa)', fontWeight: 800, wordBreak: 'break-all' }}>
                localhost:9110/api/status
              </a>
              <br />
              <b>Abriu um monte de texto</b> = o app roda, quem bloqueia é o antivírus/firewall.
              {' '}<b>Deu erro</b> = o app não subiu: abra o ícone <b>Impressora FWC</b> na Área de Trabalho
              (ou na setinha ▲ perto do relógio).
            </div>
          </div>
        )}
      </div>
    )
  }

  // ── Checando ──
  if (online === null || !st) {
    return (
      <div style={{ border: '1px solid var(--border, #2a2a3a)', borderRadius: 10, padding: 14, fontSize: 12.5, color: 'var(--text-muted)' }}>
        🖨️ Procurando o app Impressora FWC neste PC…
      </div>
    )
  }

  // ── App online ──
  return (
    <div style={{ border: '2px solid #7c3aed', borderRadius: 10, padding: 14, display: 'flex', flexDirection: 'column', gap: 12, background: 'rgba(124,58,237,0.07)' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <span style={{ fontSize: 14, fontWeight: 800 }}>🖨️ Impressora FWC</span>
        <span style={{ fontSize: 11, color: '#16a34a', fontWeight: 800 }}>● App conectado</span>
        {st.versao != null && (
          <span style={{ fontSize: 11, color: 'var(--text-muted)', fontWeight: 700 }}>v{st.versao}</span>
        )}
      </div>

      {erro && <div style={{ fontSize: 12, color: '#dc2626', fontWeight: 700 }}>{erro}</div>}

      {/* Atualização: o app se atualiza sozinho (checa a cada 3h), mas o botão força na hora.
          O botão "Atualizar agora" só existe a partir da v6; versão mais antiga vê o download. */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6, borderTop: '1px dashed var(--border)', paddingTop: 8 }}>
        {Number(st.versao) >= 6 ? (
          <>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
              <button type="button" onClick={atualizarAgora} disabled={atzBusy}
                title="Buscar e instalar a versão mais nova agora"
                style={{ width: 44, height: 44, borderRadius: '50%', border: 'none', cursor: atzBusy ? 'wait' : 'pointer',
                  background: '#7c3aed', color: '#fff', fontSize: 20, fontWeight: 800, display: 'flex', alignItems: 'center', justifyContent: 'center',
                  opacity: atzBusy ? .6 : 1, flexShrink: 0 }}>
                {atzBusy ? '…' : '🔄'}
              </button>
              <div style={{ fontSize: 12.5, color: 'var(--text)' }}>
                <b>Atualizar agora</b>
                <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>Sem esperar — busca e instala a versão nova na hora.</div>
              </div>
            </div>
            {atzMsg && <div style={{ fontSize: 12, color: 'var(--text-muted)', fontWeight: 600 }}>{atzMsg}</div>}
          </>
        ) : (
          <div style={{ fontSize: 11.5, color: 'var(--text-muted)', display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <a href={FWC_EXE_URL} download style={{ color: '#7c3aed', fontWeight: 800, textDecoration: 'none' }}>
              ⬇️ Baixar versão nova do app
            </a>
            <span>(feche o app atual e abra o baixado — depois dessa vez ele se atualiza sozinho)</span>
          </div>
        )}
      </div>

      {/* Não logado → tenta reconhecer a conta do gestor; senão, login manual */}
      {!st.logado ? (
        adotando ? (
          <div style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>🔑 Reconhecendo a conta do gestor…</div>
        ) : (
          <>
            <div style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>Entre com a conta da loja (a mesma do gestor).</div>
            <input style={inp} type="email" placeholder="E-mail" value={email} onChange={e => setEmail(e.target.value)} />
            <input style={inp} type="password" placeholder="Senha" value={senha} onChange={e => setSenha(e.target.value)} />
            <button type="button" disabled={busy} style={btnRoxo} onClick={() => acao('/login', { email, senha })}>Entrar</button>
          </>
        )
      ) : (
        <>
          {/* Loja (só se tiver mais de uma e ainda não escolheu) */}
          {!st.empresaId && st.empresas?.length > 0 && (
            <div>
              <div style={{ fontSize: 12, fontWeight: 700, color: 'var(--text-muted)', marginBottom: 6 }}>Sua conta tem mais de uma loja — escolha qual imprime:</div>
              <select style={inp} defaultValue="" onChange={e => e.target.value && acao('/empresa', { empresa_id: e.target.value })}>
                <option value="">Selecione a loja</option>
                {st.empresas.map(e => <option key={e.id} value={e.id}>{e.nome}</option>)}
              </select>
            </div>
          )}

          {/* Status */}
          <div style={{ fontSize: 12.5, color: 'var(--text)' }}>
            <div>Loja: <b>{st.loja || '—'}</b></div>
            <div>Impressora: <b style={{ color: st.impressora ? '#16a34a' : '#dc2626' }}>{st.impressora || 'nenhuma escolhida'}</b></div>
          </div>

          {/* Escolher impressora */}
          <div>
            <div style={{ fontSize: 12, fontWeight: 700, color: 'var(--text-muted)', marginBottom: 6 }}>Impressora (todas as instaladas neste PC)</div>
            <select style={inp} value={st.impressora || ''} onChange={e => acao('/printer', { printer: e.target.value })}>
              <option value="">Selecione a impressora</option>
              {(st.impressoras || []).map(p => <option key={p} value={p}>{p}</option>)}
            </select>
            {/* Escape: SÓ aparece quando o Windows não listou nenhuma impressora —
                aí o usuário digita o nome exato. Com impressora detectada, fica escondido. */}
            {(st.impressoras || []).length === 0 && (
              <>
                <div style={{ fontSize: 12, fontWeight: 700, color: 'var(--text-muted)', margin: '10px 0 6px' }}>
                  ⚠️ Nenhuma impressora foi detectada. Digite o nome EXATO (Windows → Impressoras):
                </div>
                <div style={{ display: 'flex', gap: 8 }}>
                  <input style={{ ...inp, flex: 1 }} placeholder="Ex.: POS-80 / EPSON TM-T20"
                    value={nomeManual} onChange={e => setNomeManual(e.target.value)} />
                  <button type="button" disabled={busy || !nomeManual.trim()} style={{ ...btnRoxo, opacity: (busy || !nomeManual.trim()) ? .6 : 1 }}
                    onClick={() => acao('/printer', { printer: nomeManual.trim() })}>Salvar</button>
                </div>
                <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 4 }}>Copie o nome exatinho como aparece no Windows (Configurações → Impressoras e scanners).</div>
              </>
            )}
          </div>

          {/* Papel deste PC (v20+). Só aparece em quem já atualizou: nas versões
              antigas o app ignora o comando e o botão mentiria. */}
          {Number(st.versao) >= 20 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
              <label style={{ fontSize: 12.5, fontWeight: 800 }}>O que ESTA impressora imprime</label>
              <select value={st.setor || 'tudo'} disabled={busy} style={inp}
                onChange={e => acao('/setor', { setor: e.target.value })}>
                <option value="tudo">📄 Tudo</option>
                <option value="cozinha">🍳 Só cozinha</option>
                <option value="frente">🧾 Só frente (salão)</option>
              </select>
              <div style={{ fontSize: 11.5, color: 'var(--text-muted)', lineHeight: 1.45 }}>
                Vale pelas categorias marcadas em <b>Produtos → Categorias</b>. Com uma impressora só, deixe em Tudo.
              </div>
            </div>
          )}

          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button type="button" disabled={busy || !st.impressora} style={{ ...btnVerde, opacity: (busy || !st.impressora) ? .6 : 1 }} onClick={() => acao('/teste')}>Imprimir cupom de teste</button>
            <button type="button" disabled={busy} style={{ ...btnRoxo, background: '#374151' }} onClick={() => acao('/logout')}>Sair (trocar conta)</button>
          </div>
        </>
      )}
    </div>
  )
}

function ToggleRow({ label, ativo, onToggle }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
      <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--text)' }}>{label}</span>
      <button
        type="button"
        onClick={onToggle}
        aria-pressed={ativo}
        style={{
          width: 44, height: 24, borderRadius: 20, border: 'none', cursor: 'pointer',
          position: 'relative', flexShrink: 0,
          background: ativo ? 'var(--primary, #7c3aed)' : 'var(--border, #3a3a4a)',
          transition: 'background .15s',
        }}
      >
        <span style={{
          position: 'absolute', top: 3, left: ativo ? 23 : 3, width: 18, height: 18,
          borderRadius: '50%', background: '#fff', transition: 'left .15s',
        }} />
      </button>
    </div>
  )
}

// Botões da barra lateral direita (extensível — é só adicionar itens aqui)
const RIGHTBAR_BOTOES = [
  {
    id: 'impressora', label: 'Impressora',
    icon: (
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <polyline points="6 9 6 2 18 2 18 9"/>
        <path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/>
        <rect x="6" y="14" width="12" height="8"/>
      </svg>
    ),
  },
  {
    id: 'salao', label: 'Mesas',
    icon: (
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M3 11h18"/>
        <path d="M5 11V8a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v3"/>
        <path d="M6 11v9"/>
        <path d="M18 11v9"/>
      </svg>
    ),
  },
  {
    id: 'chat', label: 'Mensagens',
    icon: (
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/>
      </svg>
    ),
  },
  {
    id: 'catalogo', label: 'Catálogo',
    icon: (
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <rect x="3" y="3" width="7" height="7" rx="1"/>
        <rect x="14" y="3" width="7" height="7" rx="1"/>
        <rect x="14" y="14" width="7" height="7" rx="1"/>
        <rect x="3" y="14" width="7" height="7" rx="1"/>
      </svg>
    ),
  },
  // Saiu o "Hoje" (17/10/2026): ele listava os concluidos do dia, que ja estao
  // na coluna "Concluidos hoje" do quadro, no Portal e no app - e a unica coisa
  // so dele, reimprimir o cupom, tem botao no proprio card do pedido. No lugar
  // entrou o Caixa, que nasceu agora e nao tinha porta no gestor.
  {
    // ATALHO: a tela de Caixa ja esta no gestor, dentro de Mesas (aba Caixa).
    // So faltava uma porta na barra — pra chegar nela a pessoa tinha que abrir
    // Mesas e lembrar que o caixa estava escondido ali dentro.
    id: 'caixa', label: 'Caixa', soFinanceiro: true, abreSalao: 'caixa',
    icon: (
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <rect x="2" y="6" width="20" height="12" rx="2"/>
        <circle cx="12" cy="12" r="2.5"/>
        <path d="M6 12h.01"/>
        <path d="M18 12h.01"/>
      </svg>
    ),
  },
  {
    id: 'entregadores', label: 'Entregadores',
    icon: (
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <circle cx="5" cy="17" r="3"/>
        <circle cx="19" cy="17" r="3"/>
        <path d="M8 17h8M5 14l2-7h8l3 7"/>
        <path d="M13 7l1-4h3"/>
      </svg>
    ),
  },
  {
    // Abre o Portal (relatórios, financeiro, catálogo completo) sem sair do
    // gestor nem do app — ver lib/portalNoGestor.js. Só dono e vendedor.
    id: 'portal', label: 'Portal', soFinanceiro: true, abrePortal: true,
    icon: (
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <rect x="3" y="3" width="18" height="18" rx="2"/>
        <path d="M3 9h18"/>
        <path d="M9 21V9"/>
      </svg>
    ),
  },
]

// ── Onde o motoboy está (mig 0245) ──────────────────────────────────────────
// A hora do ponto vem SEMPRE junto, e em cor: sem isso, um pino de 40 minutos
// atrás parece motoboy parado na esquina, e a loja liga cobrando à toa.
function quantoTempo(iso, agora) {
  const min = Math.floor((agora - new Date(iso).getTime()) / 60000)
  if (!Number.isFinite(min)) return null
  if (min < 1) return 'agora'
  if (min < 60) return `há ${min} min`
  const h = Math.floor(min / 60)
  return h < 24 ? `há ${h}h` : `há ${Math.floor(h / 24)}d`
}

function PosicaoDoEntregador({ pos, agora, onAbrir }) {
  if (!pos) {
    return (
      <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginBottom: 8 }}>
        📍 sem posição — ele precisa abrir o app e permitir a localização
      </div>
    )
  }
  const min = Math.floor((agora - new Date(pos.atualizado_em).getTime()) / 60000)
  // Verde = ponto fresco; amarelo = já tem idade; cinza = velho demais pra guiar
  // decisão (o app ficou fechado).
  const cor = min <= 5 ? '#16a34a' : min <= 20 ? '#f59e0b' : 'var(--text-muted)'
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
      <span style={{ fontSize: 11.5, fontWeight: 700, color: cor }}>
        📍 {quantoTempo(pos.atualizado_em, agora)}
      </span>
      <span
        role="button" tabIndex={0}
        onClick={ev => { ev.stopPropagation(); onAbrir() }}
        onKeyDown={ev => { if (ev.key === 'Enter') { ev.stopPropagation(); onAbrir() } }}
        style={{
          fontSize: 11.5, fontWeight: 800, color: '#7c3aed', cursor: 'pointer',
          border: '1px solid #7c3aed', borderRadius: 20, padding: '2px 10px',
        }}>
        Ver no mapa
      </span>
    </div>
  )
}

// Mapa com o motoboy, a loja e as entregas que ele está levando. Mesmo Leaflet +
// OpenStreetMap do resto do sistema (sem chave paga, sem cobrança por acesso).
function ModalMapaEntregador({ entregador, pos, paradas = [], empresa, agora, onFechar }) {
  useVoltarFecha(true, onFechar) // botão voltar do celular fecha esta janela
  const divRef = useRef(null)
  const mapRef = useRef(null)
  useEffect(() => {
    if (!divRef.current || mapRef.current || !pos) return
    let morto = false
    ;(async () => {
      const L = (await import('leaflet')).default
      if (morto || !divRef.current || mapRef.current) return
      const map = L.map(divRef.current, { zoomControl: true, scrollWheelZoom: false }).setView([Number(pos.lat), Number(pos.lng)], 15)
      mapRef.current = map
      L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '© OpenStreetMap' }).addTo(map)

      const bolha = (emoji, cor) => L.divIcon({
        html: `<div style="width:34px;height:34px;background:${cor};border-radius:50%;border:3px solid #fff;box-shadow:0 2px 8px rgba(0,0,0,.4);display:flex;align-items:center;justify-content:center;font-size:17px;">${emoji}</div>`,
        className: '', iconSize: [34, 34], iconAnchor: [17, 17],
      })
      const pontos = []
      const moto = [Number(pos.lat), Number(pos.lng)]
      L.marker(moto, { icon: bolha('🛵', '#7c3aed') }).addTo(map).bindPopup(`${entregador?.nome || 'Entregador'} — ${quantoTempo(pos.atualizado_em, Date.now())}`)
      pontos.push(moto)

      if (empresa?.latitude && empresa?.longitude) {
        const loja = [Number(empresa.latitude), Number(empresa.longitude)]
        L.marker(loja, { icon: bolha('🏪', '#ef4444'), interactive: false }).addTo(map)
        pontos.push(loja)
      }
      // Só as entregas que TÊM ponto salvo: pedido sem pino não vira marcador no
      // meio do nada.
      for (const p of paradas) {
        if (p.endereco_lat == null || p.endereco_lng == null) continue
        const d = [Number(p.endereco_lat), Number(p.endereco_lng)]
        L.marker(d, { icon: bolha('📦', '#16a34a') }).addTo(map)
          .bindPopup(`#${p.numero_pedido ?? ''} — ${p.cliente_nome || 'Cliente'}`)
        pontos.push(d)
      }
      if (pontos.length > 1) map.fitBounds(pontos, { padding: [40, 40], maxZoom: 16 })
      setTimeout(() => map.invalidateSize(), 250)
    })()
    return () => { morto = true; if (mapRef.current) { mapRef.current.remove(); mapRef.current = null } }
  }, [pos, paradas, empresa, entregador])

  const semPino = paradas.filter(p => p.endereco_lat == null || p.endereco_lng == null).length
  return (
    <div className="pp-modal-overlay" onClick={onFechar} style={{ zIndex: 300 }}>
      <div onClick={ev => ev.stopPropagation()} style={{
        width: 'min(640px, 96vw)', background: 'var(--surface, #16161f)',
        border: '1px solid var(--border, #2a2a3a)', borderRadius: 14, padding: 16,
        display: 'flex', flexDirection: 'column', gap: 10,
      }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
          <strong style={{ fontSize: 15.5, color: 'var(--text)' }}>🛵 {entregador?.nome || 'Entregador'}</strong>
          <button type="button" onClick={onFechar} aria-label="Fechar"
            style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-muted)', fontSize: 24, lineHeight: 1 }}>×</button>
        </div>
        <div style={{ fontSize: 12.5, color: 'var(--text-muted)', lineHeight: 1.5 }}>
          Ponto de <strong>{pos ? quantoTempo(pos.atualizado_em, agora) : '—'}</strong>.{' '}
          {pos?.modo
            ? 'O app novo manda a posição sozinho a cada 20 s durante a entrega, mesmo com a tela apagada.'
            : 'Pelo navegador ou app antigo, a posição só anda com o app aberto — atualize o FWC Gestor pra ver ao vivo.'}
        </div>
        <div ref={divRef} style={{ width: '100%', height: 'clamp(380px, 60vh, 640px)', borderRadius: 10, overflow: 'hidden' }} />
        <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', fontSize: 12, color: 'var(--text-muted)' }}>
          <span>🛵 motoboy</span><span>🏪 loja</span><span>📦 entrega na rota ({paradas.length})</span>
          {semPino > 0 && <span style={{ color: '#f59e0b' }}>{semPino} sem ponto no mapa</span>}
        </div>
        <a href={`https://www.google.com/maps?q=${pos?.lat},${pos?.lng}`} target="_blank" rel="noopener noreferrer"
          style={{ fontSize: 12.5, color: '#60a5fa', textDecoration: 'underline' }}>
          abrir no Google Maps
        </a>
      </div>
    </div>
  )
}

// Mapa com TODOS os motoboys de uma vez, embaixo da lista. O modal de um
// entregador só responde "cadê o Fulano"; isto responde "como está a rua agora"
// — quem está perto de voltar, quem está do outro lado da cidade, quem dá pra
// mandar mais um pedido no caminho.
function MapaDosEntregadores({ entregadores, posicoes, paradasDe, empresa, agora }) {
  const divRef = useRef(null)
  const mapRef = useRef(null)
  const camadaRef = useRef(null)

  const comPosicao = entregadores.filter(e => posicoes[e.id])
  // `paradasDe` nasce de novo a cada render do painel (os pedidos recarregam
  // sozinhos). Guardado num ref, ele não entra nas dependências e o mapa para
  // de redesenhar os pinos à toa — só redesenha quando a POSIÇÃO muda.
  const paradasRef = useRef(paradasDe)
  useEffect(() => { paradasRef.current = paradasDe })

  // Cria o mapa uma vez só. Os pinos entram e saem numa camada à parte: refazer
  // o mapa a cada 20s piscava a tela e perdia o zoom que a loja tinha dado.
  useEffect(() => {
    if (!divRef.current || mapRef.current) return
    let morto = false
    ;(async () => {
      const L = (await import('leaflet')).default
      if (morto || !divRef.current || mapRef.current) return
      const centro = empresa?.latitude && empresa?.longitude
        ? [Number(empresa.latitude), Number(empresa.longitude)]
        : [-5.7945, -35.211]   // Natal, só pra o mapa nascer em algum lugar
      const map = L.map(divRef.current, { zoomControl: true, scrollWheelZoom: false }).setView(centro, 13)
      mapRef.current = map
      L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '© OpenStreetMap' }).addTo(map)
      camadaRef.current = L.layerGroup().addTo(map)
      // A altura agora depende da tela. Sem avisar o Leaflet quando ela muda,
      // metade do mapa fica cinza (ele desenha os quadradinhos pro tamanho
      // antigo). Um tempinho depois de montar também: o painel entra animado.
      setTimeout(() => map.invalidateSize(), 250)
      const aoRedimensionar = () => map.invalidateSize()
      window.addEventListener('resize', aoRedimensionar)
      map.__aoRedimensionar = aoRedimensionar
    })()
    return () => {
      morto = true
      if (mapRef.current) {
        if (mapRef.current.__aoRedimensionar) window.removeEventListener('resize', mapRef.current.__aoRedimensionar)
        mapRef.current.remove(); mapRef.current = null; camadaRef.current = null
      }
    }
  }, [empresa?.latitude, empresa?.longitude])

  // Redesenha os pinos quando as posições mudam.
  const enquadrou = useRef(false)
  useEffect(() => {
    let morto = false
    ;(async () => {
      const L = (await import('leaflet')).default
      if (morto || !mapRef.current || !camadaRef.current) return
      camadaRef.current.clearLayers()
      const pontos = []

      if (empresa?.latitude && empresa?.longitude) {
        const loja = [Number(empresa.latitude), Number(empresa.longitude)]
        L.marker(loja, {
          icon: L.divIcon({
            html: '<div style="width:32px;height:32px;background:#ef4444;border-radius:50%;border:3px solid #fff;box-shadow:0 2px 8px rgba(0,0,0,.4);display:flex;align-items:center;justify-content:center;font-size:16px;">🏪</div>',
            className: '', iconSize: [32, 32], iconAnchor: [16, 16],
          }), interactive: false,
        }).addTo(camadaRef.current)
        pontos.push(loja)
      }

      for (const e of entregadores) {
        const pos = posicoes[e.id]
        if (!pos) continue
        const min = Math.floor((agora - new Date(pos.atualizado_em).getTime()) / 60000)
        // Mesma régua de cor da lista: um pino apagado é ponto velho, não
        // motoboy sumido.
        const cor = min <= 5 ? '#16a34a' : min <= 20 ? '#f59e0b' : '#6b7280'
        const nome = (e.nome || 'Entregador').split(' ')[0]
        const rota = paradasRef.current(e.id).length
        const p = [Number(pos.lat), Number(pos.lng)]
        L.marker(p, {
          icon: L.divIcon({
            html: `<div style="display:flex;align-items:center;gap:4px;white-space:nowrap;">
                     <div style="width:30px;height:30px;background:${cor};border-radius:50%;border:3px solid #fff;box-shadow:0 2px 8px rgba(0,0,0,.45);display:flex;align-items:center;justify-content:center;font-size:15px;">🛵</div>
                     <span style="background:rgba(0,0,0,.72);color:#fff;font-size:11px;font-weight:800;padding:2px 6px;border-radius:6px;">${nome}</span>
                   </div>`,
            className: '', iconSize: [30, 30], iconAnchor: [15, 15],
          }),
        }).addTo(camadaRef.current)
          .bindPopup(`<strong>${e.nome || 'Entregador'}</strong><br>${quantoTempo(pos.atualizado_em, agora)}${rota ? `<br>${rota} na rota` : ''}`)
        pontos.push(p)
      }

      // Enquadra uma vez só: depois disso quem manda no zoom é quem está olhando.
      if (!enquadrou.current && pontos.length > 1) {
        enquadrou.current = true
        mapRef.current.fitBounds(pontos, { padding: [40, 40], maxZoom: 15 })
      }
    })()
    return () => { morto = true }
  }, [entregadores, posicoes, agora, empresa?.latitude, empresa?.longitude])

  return (
    <div style={{ border: '1px solid var(--border, #2a2a3a)', borderRadius: 12, padding: 12 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', marginBottom: 8, gap: 8 }}>
        <span style={{ fontSize: 13, fontWeight: 800, color: 'var(--text)' }}>🗺️ Onde estão os motoboys</span>
        <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
          {comPosicao.length} de {entregadores.length} com posição
        </span>
      </div>
      {/* Alto o bastante pra caber a cidade: com 300px o mapa virava uma faixa e
          dois motoboys em pontas opostas ficavam colados na borda. */}
      <div ref={divRef} style={{ width: '100%', height: 'clamp(340px, 58vh, 620px)', borderRadius: 10, overflow: 'hidden' }} />
      {comPosicao.length === 0 && (
        <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 8, lineHeight: 1.5 }}>
          Nenhum entregador mandando posição. Cada um precisa abrir o app e ligar a
          localização na faixa do topo.
        </div>
      )}
    </div>
  )
}

// Timer compacto para os cards "a aceitar"
function MiniTimer({ createdAt, aguardandoDesde, onExpirado }) {
  const [restante, setRestante] = useState(() => getTempoRestante(createdAt, aguardandoDesde))
  const expRef = useRef(false)
  useEffect(() => {
    if (restante === 0) {
      if (!expRef.current) { expRef.current = true; onExpirado() }
      return
    }
    const id = setTimeout(() => setRestante(getTempoRestante(createdAt, aguardandoDesde)), 500)
    return () => clearTimeout(id)
  }, [restante, createdAt, aguardandoDesde, onExpirado])
  const urg = getUrgencia(restante)
  const cor = urg === 'critico' ? '#ef4444' : urg === 'atencao' ? '#f59e0b' : '#16a34a'
  return <span style={{ fontSize: 11, fontWeight: 800, color: cor, whiteSpace: 'nowrap' }}>⏱ {formatarTempo(restante)}</span>
}

// Card compacto do quadro — clica pra abrir o pedido completo
// Próximo passo rápido do pedido (botão direto no card, sem abrir o pedido).
function acaoRapidaPedido(pedido) {
  const isRet = (pedido.tipo_entrega || 'entrega') === 'retirada'
  switch (pedido.status) {
    case 'confirmado':
    case 'em_preparo':
      return { status: 'pronto', label: '✓ Pronto', cor: '#1d4ed8' }
    case 'pronto':
      if (isRet) return { status: 'entregue', label: '✓ Confirmar retirada', cor: '#16a34a' }
      // Entrega do iFood: quem leva é o entregador deles, no balcão. "Despachar"
      // aqui não despacha nada (o iFood só aceita /dispatch de entrega da loja),
      // então o rótulo diz o que o clique faz de verdade: baixa a sacola.
      if (pedido.origem === 'ifood' && pedido.ifood_valores?.entregue_por === 'IFOOD') {
        // Clicar aqui equivale a entregar sem digitar código — que é permitido
        // de propósito. Quem quiser conferir abre o pedido (é lá que fica a
        // caixa dos 4 dígitos); o botão do quadro nunca segura a sacola.
        return { status: 'saiu_entrega', label: '🛵 Entreguei ao entregador', cor: '#7c3aed' }
      }
      return { status: 'saiu_entrega', label: '🛵 Despachar', cor: '#7c3aed' }
    case 'saiu_entrega':
      // Retirada: confirma no próprio gestor. Entrega por motoboy: só o CÓDIGO
      // do cliente confirma (no app do entregador) — sem botão "Entregue" aqui.
      return isRet
        ? { status: 'entregue', label: '✓ Confirmar retirada', cor: '#16a34a' }
        : null
    default:
      return null
  }
}

// Passo pra TRÁS (desfazer quando avançou errado / quer trocar).
function acaoVoltarPedido(pedido) {
  // iFood segue o fluxo dele — não existe "cancelar despacho" no iFood; não mostra.
  const isIfood = pedido.origem === 'ifood'
  switch (pedido.status) {
    case 'pronto':       return { status: 'em_preparo', label: '↩ Voltar pra cozinha' }
    case 'saiu_entrega': return isIfood ? null : { status: 'pronto', label: '↩ Cancelar despacho' }
    default:             return null
  }
}

// Tempo decorrido (pra "há X min" na cozinha e "despachado há X min")
function minutosDesde(iso) {
  if (!iso) return null
  const m = Math.floor((Date.now() - new Date(iso).getTime()) / 60000)
  return m < 0 ? 0 : m
}
function tempoDecorridoTxt(iso) {
  const m = minutosDesde(iso)
  if (m == null) return ''
  if (m < 1) return 'agora'
  if (m < 60) return `há ${m} min`
  const h = Math.floor(m / 60), r = m % 60
  return r ? `há ${h}h${r}min` : `há ${h}h`
}
// Pedido em preparo/pronto atrasado? usa a previsão do preparo; senão 40 min de teto.
const ATRASO_PADRAO_MIN = 40
// Pedido agendado conta o tempo da HORA COMBINADA, não de quando foi feito:
// senão o almoço pedido às 8h já nasce "em atraso" ao entrar na cozinha.
const relogioDoPedido = (p) => {
  // Janela que já começou quando o pedido entrou (a loja que entrega "das 08h
  // às 18h" recebe pedido ao meio-dia) não pode contar desde as 08h: nasceria
  // atrasado. Vale o que for MAIS RECENTE entre a hora combinada e a criação.
  const a = p?.agendado_para
  if (a && new Date(a).getTime() > new Date(p?.created_at).getTime()) return a
  return p?.created_at
}

function pedidoAtrasado(pedido) {
  if (!['confirmado', 'em_preparo', 'pronto'].includes(pedido.status)) return false
  // Venda de balcao e entregue na hora, na frente do cliente: ninguem clica
  // "Pronto", e o cartao ficava vermelho "em atraso ha 1h" sem atraso nenhum.
  if (pedido.origem === 'balcao') return false
  if (pedido.pronto_previsto_at) return Date.now() > new Date(pedido.pronto_previsto_at).getTime()
  const m = minutosDesde(relogioDoPedido(pedido))
  return m != null && m > ATRASO_PADRAO_MIN
}

// Filtro de período por data (created_at). 'tudo' | 'hoje' | '7d' | '30d'.
function dentroDoPeriodo(iso, periodo) {
  if (periodo === 'tudo' || !iso) return true
  const d = new Date(iso).getTime()
  if (periodo === 'hoje') { const s = new Date(); s.setHours(0, 0, 0, 0); return d >= s.getTime() }
  if (periodo === '7d') return d >= Date.now() - 7 * 86400000
  if (periodo === '30d') return d >= Date.now() - 30 * 86400000
  return true
}
const PERIODOS_ENT = [['hoje', 'Hoje'], ['7d', '7 dias'], ['30d', '30 dias'], ['tudo', 'Tudo']]

// Mini-modal: pede o código de retirada ao concluir um pedido de retirada.
// Igual ao motoboy na entrega — só conclui se o código bater com o do pedido
// (ex.: o código de retirada que veio do iFood).
function ModalCodigoRetirada({ pedido, onOk, onCancelar }) {
  useVoltarFecha(true, onCancelar) // botão voltar do celular fecha esta janela
  const [digitos, setDigitos] = useState(['', '', '', ''])
  const [erro, setErro] = useState(null)
  const [validando, setValidando] = useState(false)
  const refs = useRef([])
  const ehIfood = pedido.origem === 'ifood'
  useEffect(() => { const t = setTimeout(() => refs.current[0]?.focus(), 60); return () => clearTimeout(t) }, [])
  function change(i, v) {
    const d = v.replace(/\D/g, '').slice(-1)
    const novos = [...digitos]; novos[i] = d; setDigitos(novos); setErro(null)
    if (d && i < 3) refs.current[i + 1]?.focus()
  }
  function keyDown(i, e) {
    if (e.key === 'Backspace' && !digitos[i] && i > 0) {
      const n = [...digitos]; n[i - 1] = ''; setDigitos(n); refs.current[i - 1]?.focus()
    }
  }
  async function confirmar() {
    const codigo = digitos.join('')
    // iFood: valida o código NA API do iFood (verifyDeliveryCode) — igual ao motoboy
    // na entrega. Se o iFood aceitar, ele conclui a retirada e a gente marca entregue.
    if (ehIfood) {
      setValidando(true); setErro(null)
      try {
        const { data, error } = await supabase.functions.invoke('ifood-integration', {
          body: { acao: 'verify_delivery_code', pedido_id: pedido.id, codigo },
        })
        if (error || !data?.valid) {
          setErro('Código do iFood inválido. Confira com o cliente.')
          setDigitos(['', '', '', '']); refs.current[0]?.focus(); return
        }
        onOk()
      } catch {
        setErro('Erro ao validar no iFood. Tente de novo.')
      } finally {
        setValidando(false)
      }
      return
    }
    // Nossa loja: compara com o código do pedido
    if (codigo !== String(pedido.codigo_entrega ?? '').trim()) {
      setErro('Código incorreto. Confira com o cliente.')
      setDigitos(['', '', '', '']); refs.current[0]?.focus(); return
    }
    onOk()
  }
  return (
    <div className="pp-modal-overlay" onClick={onCancelar} style={{ zIndex: 130 }}>
      <div onClick={e => e.stopPropagation()} className="pp-modal" style={{ width: 'min(360px, 94vw)', padding: 22, textAlign: 'center' }}>
        <h3 style={{ margin: '0 0 4px' }}>Confirmar retirada</h3>
        <p style={{ fontSize: 13, color: 'var(--text-muted)', margin: '0 0 16px' }}>
          Pedido #{pedido.numero_pedido} · {ehIfood
            ? <>peça ao cliente o <strong>código de confirmação do iFood</strong> (4 dígitos, no app dele):</>
            : <>peça o <strong>código de retirada</strong> ao cliente:</>}
        </p>
        <div style={{ display: 'flex', gap: 8, justifyContent: 'center', margin: '0 0 12px' }}>
          {[0, 1, 2, 3].map(i => (
            <input key={i} ref={el => { refs.current[i] = el }} type="text" inputMode="numeric" maxLength={1}
              value={digitos[i]} onChange={e => change(i, e.target.value)} onKeyDown={e => keyDown(i, e)}
              style={{ width: 52, height: 58, textAlign: 'center', fontSize: 24, fontWeight: 800, borderRadius: 10,
                border: `2px solid ${erro ? '#ef4444' : '#444'}`, background: '#0f0f1a', color: '#fff', outline: 'none' }} />
          ))}
        </div>
        {erro && <p style={{ color: '#ef4444', fontSize: 12, margin: '0 0 10px' }}>{erro}</p>}
        <div style={{ display: 'flex', gap: 8 }}>
          <button type="button" className="pp-btn pp-btn-recusar" onClick={onCancelar} style={{ flex: '0 0 auto' }}>Cancelar</button>
          <button type="button" className="pp-btn pp-btn-avancar" onClick={confirmar}
            disabled={digitos.some(d => d === '') || validando} style={{ flex: 1 }}>
            {validando ? 'Validando no iFood...' : 'Confirmar retirada'}
          </button>
        </div>
      </div>
    </div>
  )
}

// Quem saiu com a sacola. Abre no clique do "Despachar" — antes o botão
// despachava direto e o pedido ia pra rota com o motoqueiro VAZIO.
//
// POR QUÊ: na CDBom o aviso de "saiu para entrega" vinha sempre do app do
// Jonathan (162 pedidos em 30 dias). No dia 03/11 ninguém atribuiu ele ao
// #1617: o pedido ficou parado em "Pronto", a cliente recebeu só o
// "confirmado" e, 6 horas depois, a rotina `auto-concluir-pedidos-6h` fechou
// o pedido com os gatilhos desligados — ou seja, calada. Pra loja o pedido
// aparecia "entregue" e ninguém sabia que a cliente nunca foi avisada.
//
// Escolher aqui resolve as duas coisas de uma vez: o pedido nunca vai pra rota
// sem dono, e o despacho (status `saiu_entrega`) é o que dispara o WhatsApp
// "seu pedido saiu para entrega". Um UPDATE só, com o entregador junto.
function ModalEscolherMotoboy({ pedido, entregadores = [], onEscolher, onCancelar }) {
  useVoltarFecha(true, onCancelar) // botão voltar do celular fecha esta janela
  const [salvando, setSalvando] = useState(null)
  async function escolher(entregadorId) {
    if (salvando) return
    setSalvando(entregadorId ?? 'sem')
    await onEscolher(entregadorId)
  }
  // PORTAL no <body>, de propósito. A janela nascia DENTRO do cartão do quadro
  // (.pp-mini), que tem `:active { transform: scale(.99) }`. Apertar o nome do
  // motoqueiro deixava o cartão "active", o transform virava o novo referencial
  // do position:fixed e a janela pulava pra dentro do cartão no meio do clique:
  // o dedo soltava no fundo escuro = "Cancelar". Fechava e não despachava nada
  // (CDBom, 04/11/2026). Fora do cartão, nenhum estilo dele alcança a janela.
  // O fundo só fecha se o clique COMEÇOU e TERMINOU nele (e.target === fundo).
  const fecharPeloFundo = useRef(false)
  return createPortal(
    <div className="pp-modal-overlay" style={{ zIndex: 130 }}
      onMouseDown={e => { fecharPeloFundo.current = e.target === e.currentTarget }}
      onClick={e => {
        e.stopPropagation()
        if (e.target === e.currentTarget && fecharPeloFundo.current && !salvando) onCancelar()
        fecharPeloFundo.current = false
      }}>
      <div onClick={e => e.stopPropagation()} className="pp-modal" style={{ width: 'min(380px, 94vw)', padding: 22 }}>
        <h3 style={{ margin: '0 0 4px' }}>Quem saiu com o pedido?</h3>
        <p style={{ fontSize: 13, color: 'var(--text-muted)', margin: '0 0 16px' }}>
          Pedido #{pedido.numero_pedido} · {pedido.cliente_nome || '—'}
          <br />Ao escolher, o cliente recebe no WhatsApp que o pedido saiu. 🛵
        </p>

        {entregadores.length > 0 ? (
          <div style={{ display: 'grid', gap: 8 }}>
            {entregadores.map(en => (
              <button key={en.id} type="button" className="pp-btn pp-btn-avancar"
                disabled={!!salvando}
                onClick={() => escolher(en.id)}
                style={{ width: '100%', justifyContent: 'flex-start', fontSize: 15, fontWeight: 700 }}>
                {salvando === en.id ? 'Despachando...' : `🛵 ${en.nome}`}
              </button>
            ))}
          </div>
        ) : (
          <p style={{ fontSize: 13, color: '#f59e0b', margin: '0 0 12px', lineHeight: 1.5 }}>
            Nenhum entregador cadastrado ainda. Cadastre a equipe em
            <strong> Entregadores</strong> pra saber quem levou cada pedido.
          </p>
        )}

        {/* A saída de emergência existe de propósito: loja sem entregador
            cadastrado, ou a dona que leva ela mesma, não pode ficar sem
            despachar — e o cliente precisa do aviso de qualquer jeito. */}
        <button type="button" disabled={!!salvando} onClick={() => escolher(null)}
          style={{ marginTop: 14, width: '100%', padding: '8px', borderRadius: 8, cursor: 'pointer',
            fontWeight: 600, fontSize: 13, border: '1px solid var(--border, #2a2a3a)',
            background: 'none', color: 'var(--text-muted)' }}>
          {salvando === 'sem' ? 'Despachando...' : 'Despachar sem informar o motoqueiro'}
        </button>
        <button type="button" disabled={!!salvando} onClick={onCancelar}
          style={{ marginTop: 6, width: '100%', padding: '8px', borderRadius: 8, cursor: 'pointer',
            fontWeight: 600, fontSize: 13, border: 'none', background: 'none', color: 'var(--text-muted)' }}>
          Cancelar
        </button>
      </div>
    </div>,
    // Na .pp-root, não no <body>: as cores do painel (--pp-card, tema claro/
    // escuro) moram nela. No <body> a janela saiu transparente.
    document.querySelector('.pp-root') ?? document.body,
  )
}

function CardMini({ pedido, onClick, onExpirado, onAvancar, onVoltar, onAtribuir, entregadores = [], pediuDeNovo = false }) {
  const oc = ORIGEM_CONFIG[pedido.origem] ?? ORIGEM_CONFIG.cardapio
  const itens = Array.isArray(pedido.itens) ? pedido.itens : []
  const qtdItens = itens.reduce((s, i) => s + Number(i.qtd ?? i.quantidade ?? 1), 0)
  const hora = new Date(pedido.created_at).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })
  const isRetirada = (pedido.tipo_entrega || 'entrega') === 'retirada'
  // Loja com cooperativa: o login é compartilhado, então vale o nome da pessoa
  // que o motoboy escolheu em "Quem é você hoje?".
  const entregadorNome = pedido.entregador_pessoa
    ? pedido.entregador_pessoa
    : pedido.entregador_id
      ? (entregadores.find(en => en.id === pedido.entregador_id)?.nome || 'Entregador')
      : null
  const aguardandoEntregador = pedido.status === 'pronto' && !pedido.entregador_id && !isRetirada
  // Em que pé está o motoqueiro do iFood. Vale desde a cozinha: saber que já
  // tem alguém designado muda a ordem do que se monta primeiro.
  const etapaMoto = pedido.origem === 'ifood' ? ETAPA_MOTOBOY[pedido.ifood_entregador_etapa] : null
  const etapaMotoHora = etapaMoto && pedido.ifood_entregador_em
    ? new Date(pedido.ifood_entregador_em).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })
    : null
  const acao = onAvancar ? acaoRapidaPedido(pedido) : null
  const voltar = onVoltar ? acaoVoltarPedido(pedido) : null
  // Despacho de entrega NOSSA: pergunta quem levou antes de mandar pra rota.
  // O entregador do iFood não entra aqui — a sacola sai com o motoqueiro deles,
  // que não está no nosso cadastro.
  const entregaDoIfood = pedido.origem === 'ifood' && pedido.ifood_valores?.entregue_por === 'IFOOD'
  const perguntaMotoboy = !!acao && acao.status === 'saiu_entrega'
    && !isRetirada && !entregaDoIfood && !pedido.entregador_id && !!onAtribuir
  const [escolhendoMotoboy, setEscolhendoMotoboy] = useState(false)
  // Entregador e status num UPDATE só: o gatilho do aviso roda uma vez, com o
  // pedido já tendo dono. Em duas gravações o WhatsApp saía antes do motoqueiro
  // entrar, e o histórico do entregador nascia furado.
  async function despacharCom(entregadorId) {
    setEscolhendoMotoboy(false)
    await onAvancar(pedido.id, 'saiu_entrega', entregadorId ? { entregador_id: entregadorId } : {})
  }
  return (
    <div role="button" tabIndex={0}
      // Com a janela do motoqueiro aberta, o cartão não abre o pedido: o
      // Despachar do quadro tem que ir direto pra escolha do entregador.
      onClick={() => { if (!escolhendoMotoboy) onClick?.() }}
      onKeyDown={e => { if (e.key === 'Enter' && !escolhendoMotoboy) onClick?.() }}
      className="pp-mini" style={{ borderLeft: `3px solid ${oc.borda}`, cursor: 'pointer' }}>
      <div className="pp-mini-top">
        <span className="pp-mini-num">
          {pedido.origem === 'ifood' && pedido.ifood_display_id
            ? <>iFood #{pedido.ifood_display_id} <span style={{ fontWeight: 600, opacity: .6, fontSize: '.85em' }}>#{pedido.numero_pedido ?? ''}</span></>
            : `#${pedido.numero_pedido ?? pedido.id.slice(-4).toUpperCase()}`
          } · {fmt(pedido.total)}
        </span>
        {pedido.status === 'aguardando' && onExpirado && !pagoOnline(pedido) && !agendadoAindaVai(pedido) && (
          <MiniTimer createdAt={inicioDoAceite(pedido)} aguardandoDesde={null} onExpirado={() => onExpirado(pedido.id)} />
        )}
      </div>
      <div className="pp-mini-sub">{hora} · {pedido.cliente_nome || '—'}</div>
      <div className="pp-mini-tags">
        {pedido.origem === 'ifood' && pedido.ifood_valores?.loja && (
          <span className="pp-mini-badge" style={{ background: 'rgba(234,29,44,.15)', color: '#ea1d2c' }}>
            {pedido.ifood_valores.loja}
          </span>
        )}
        {pedido.agendado_para && (
          <span className="pp-mini-badge" style={{ background: 'rgba(14,165,233,.18)', color: '#0284c7' }}>
            {pedido.encomenda
              ? `🎂 ENCOMENDA ${pedido.encomenda_com_hora
                  ? rotuloAgendado(pedido.agendado_para, { comData: true })
                  : rotuloAgendado(pedido.agendado_para, { comData: true }).replace(/\s+(das|às)\s.*$/, '')}`
              : <>🗓️ {rotuloAgendado(pedido.agendado_para, { comData: true, ate: pedido.agendado_ate })}</>}
          </span>
        )}
        <span className="pp-mini-badge" style={{ background: oc.bg, color: oc.color }}>{oc.label}</span>
        {ehPixNaoPago(pedido) && (
          <span className="pp-mini-badge" style={{ background: '#d97706', color: '#fff' }}>Não pagou o Pix</span>
        )}
        {pediuDeNovo && (
          <span className="pp-mini-badge" style={{ background: 'rgba(22,163,74,.18)', color: '#16a34a' }}>já pediu de novo</span>
        )}
        <span className="pp-mini-itens">{qtdItens} {qtdItens === 1 ? 'item' : 'itens'}</span>
        {isRetirada && <span className="pp-mini-itens">{pedido.origem === 'balcao' ? 'Balcão' : 'Retirada'}</span>}
        {entregadorNome && <span className="pp-mini-itens">🛵 {entregadorNome}</span>}
        {/* Sabendo a etapa do motoqueiro, ela vale mais que o "aguardando" genérico */}
        {etapaMoto && pedido.status !== 'entregue' && (
          <span className="pp-mini-itens" style={{ color: etapaMoto.cor, fontWeight: 700 }}>
            🛵 {etapaMoto.txt}{etapaMotoHora ? ` · ${etapaMotoHora}` : ''}
          </span>
        )}
        {aguardandoEntregador && !etapaMoto && (
          <span className="pp-mini-itens" style={{ color: '#a16207' }}>
            {pedido.origem === 'ifood' && pedido.ifood_valores?.entregue_por === 'IFOOD'
              ? 'aguardando o entregador do iFood'
              : 'aguardando entregador'}
          </span>
        )}
        {['confirmado', 'em_preparo', 'pronto'].includes(pedido.status) && (
          pedidoAtrasado(pedido)
            ? <span className="pp-mini-badge" style={{ background: '#dc2626', color: '#fff' }}>⚠️ Em atraso · {tempoDecorridoTxt(relogioDoPedido(pedido))}</span>
            : <span className="pp-mini-itens">⏱ {tempoDecorridoTxt(relogioDoPedido(pedido))}</span>
        )}
        {pedido.status === 'saiu_entrega' && !isRetirada && (
          <span className="pp-mini-itens" style={{ color: '#7c3aed', fontWeight: 700 }}>
            {pedido.origem === 'ifood' && pedido.ifood_valores?.entregue_por === 'IFOOD'
              ? '🛵 Com o entregador do iFood '
              : '🛵 Despachado '}
            {tempoDecorridoTxt(pedido.saiu_entrega_at || pedido.updated_at)}
          </span>
        )}
      </div>
      {acao && (
        <button type="button"
          onClick={e => {
            e.stopPropagation()
            if (perguntaMotoboy) { setEscolhendoMotoboy(true); return }
            onAvancar(pedido.id, acao.status)
          }}
          style={{ marginTop: 8, width: '100%', padding: '8px 10px', borderRadius: 8, cursor: 'pointer',
            fontWeight: 800, fontSize: 15, border: `1.5px solid ${acao.cor}`, background: `${acao.cor}1e`, color: acao.cor }}>
          {acao.label}
        </button>
      )}
      {escolhendoMotoboy && (
        <div onClick={e => e.stopPropagation()}>
          <ModalEscolherMotoboy pedido={pedido} entregadores={entregadores}
            onEscolher={despacharCom} onCancelar={() => setEscolhendoMotoboy(false)} />
        </div>
      )}
      {voltar && (
        <button type="button"
          onClick={e => { e.stopPropagation(); onVoltar(pedido.id, voltar.status) }}
          style={{ marginTop: 6, width: '100%', padding: '5px', borderRadius: 8, cursor: 'pointer',
            fontWeight: 600, fontSize: 13, border: '1px solid var(--border, #2a2a3a)', background: 'none', color: 'var(--text-muted)' }}>
          {voltar.label}
        </button>
      )}
    </div>
  )
}

// Card compacto de uma mesa (autoatendimento por QR) no quadro do gestor
// Uma linha de item da comanda de mesa. Mostra o preço à direita; o ADM
// (podeEditarPreco) clica no preço pra digitar outro valor — ex.: açaí no peso,
// que só tem valor depois de pesar. Vale só pra essa comanda.
function LinhaItemMesa({ comanda, it, onItemPronto, onEditarPreco, podeEditarPreco }) {
  const { nome, complementos } = separarItem(it)
  // `it` é um grupo (agruparItensComanda): pronto só quando todos os
  // lançamentos dele já estão prontos.
  const pronto = (it.itens ?? [it]).every(x => x.status === 'pronto' || x.status === 'entregue')
  const q = Number(it.quantidade ?? 1)
  const pu = Number(it.preco_unitario ?? 0)
  const [editando, setEditando] = useState(false)
  const [valor, setValor] = useState('')
  function abrir() { setValor(pu ? String(pu).replace('.', ',') : ''); setEditando(true) }
  function salvar() {
    const n = Number(String(valor).replace(',', '.'))
    if (Number.isFinite(n) && n >= 0 && n !== pu) onEditarPreco(comanda, it, n)
    setEditando(false)
  }
  return (
    <div style={{ fontSize: 12.5, display: 'flex', alignItems: 'flex-start', gap: 6 }}>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ color: pronto ? '#16a34a' : 'var(--text)' }}>
          {pronto ? '✓ ' : ''}{q}× {nome}
        </div>
        {complementos.map((c, j) => (
          <div key={j} style={{ fontSize: 11, color: 'var(--text-muted)', paddingLeft: 14 }}>{Number(c?.qtd ?? 1)}× {c?.nome ?? c}</div>
        ))}
      </div>
      {editando ? (
        <input
          autoFocus type="text" inputMode="decimal" value={valor}
          onChange={e => setValor(e.target.value)}
          onBlur={salvar}
          onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); salvar() } else if (e.key === 'Escape') setEditando(false) }}
          placeholder="0,00"
          style={{ flexShrink: 0, width: 62, padding: '2px 6px', fontSize: 12, borderRadius: 6,
            border: '1.5px solid #7c3aed', background: 'var(--surface)', color: 'var(--text)', textAlign: 'right' }}
        />
      ) : podeEditarPreco ? (
        <button type="button" onClick={abrir} title="Editar preço deste item"
          style={{ flexShrink: 0, padding: '2px 6px', borderRadius: 6, cursor: 'pointer', fontSize: 12, fontWeight: 700,
            border: '1px dashed var(--border)', background: 'transparent', color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>
          {fmt(pu * q)} ✎
        </button>
      ) : (
        <span style={{ flexShrink: 0, fontSize: 12, color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>{fmt(pu * q)}</span>
      )}
      {!pronto && onItemPronto && (
        <button type="button" title="Marcar este item pronto" onClick={() => onItemPronto(comanda, it)}
          style={{ flexShrink: 0, padding: '3px 8px', borderRadius: 6, cursor: 'pointer', fontSize: 11, fontWeight: 800,
            border: '1px solid #22c55e', background: 'rgba(34,197,94,.12)', color: '#16a34a' }}>
          ✓
        </button>
      )}
    </div>
  )
}

function CardMesa({ comanda, taxaPct = 0, onPronto, onItemPronto, onFecharConta, onConfirmarLiberar, onImprimir, onImprimirConta, onEditarPreco, podeEditarPreco, onAjustarTaxa }) {
  const itens = Array.isArray(comanda.comanda_itens) ? comanda.comanda_itens : []
  const subtotal = itens.reduce((s, it) => s + Number(it.preco_unitario ?? 0) * Number(it.quantidade ?? 1), 0)
  const hora = new Date(comanda.created_at).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })
  const pendentes = itens.filter(it => it.status !== 'pronto' && it.status !== 'entregue')
  const aguardando = comanda.status === 'aguardando_conferencia'
  const taxaAplicada = (comanda.fechamento_pendente || {}).aplicar_taxa !== false // garçom fecha com 10% por padrão
  // O card mostrava só a soma dos itens: o ADM conferia a mesa azul por um valor
  // MENOR do que o cliente pagou, na loja que cobra serviço. Aqui o topo já sai
  // com a taxa que vai ser cobrada de verdade (a do fechamento do garçom).
  const taxa = calcularTaxa(itens, taxaPct, aguardando ? taxaAplicada : true)
  const total = subtotal + taxa
  return (
    <div className="pp-mini" style={{ borderLeft: `3px solid ${aguardando ? '#3b82f6' : '#db2777'}`, cursor: 'default' }}>
      <div className="pp-mini-top" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
        <span className="pp-mini-num" style={{ flex: 1, minWidth: 0 }}>
          🍽️ {rotuloComanda(comanda)} · {fmt(total)}
          {taxa > 0 && (
            <span style={{ fontWeight: 600, fontSize: 11.5, color: 'var(--text-muted)' }}>
              {' '}({fmt(subtotal)} + {fmt(taxa)} de serviço)
            </span>
          )}
        </span>
        {onImprimir && itens.length > 0 && (
          <button type="button" title="Imprimir comanda na cozinha" aria-label="Imprimir comanda"
            onClick={() => onImprimir(comanda)}
            style={{ flexShrink: 0, padding: '4px 9px', borderRadius: 7, cursor: 'pointer', fontSize: 14, lineHeight: 1,
              border: '1px solid var(--border)', background: 'var(--surface)', color: 'var(--text)' }}>
            🖨️
          </button>
        )}
      </div>
      <div className="pp-mini-sub">{hora} · autoatendimento (QR)</div>
      <div style={{ marginTop: 6, display: 'flex', flexDirection: 'column', gap: 5 }}>
        {/* Mesmo produto lançado várias vezes aparece numa linha só ("3× Amstel"). */}
        {agruparItensComanda(itens).map(it => (
          <LinhaItemMesa key={it.chave} comanda={comanda} it={it} onItemPronto={onItemPronto}
            onEditarPreco={onEditarPreco} podeEditarPreco={podeEditarPreco} />
        ))}
      </div>
      {onPronto && (pendentes.length > 0 ? (
        <button type="button" onClick={() => onPronto(comanda)}
          style={{ marginTop: 8, width: '100%', padding: '8px 0', borderRadius: 8, cursor: 'pointer', fontWeight: 800, fontSize: 12.5,
            border: '1.5px solid #22c55e', background: 'rgba(34,197,94,.14)', color: '#16a34a' }}>
          ✓ Marcar tudo pronto
        </button>
      ) : (
        <div style={{ marginTop: 8, textAlign: 'center', fontSize: 12.5, fontWeight: 800, color: '#16a34a' }}>✓ Tudo pronto</div>
      ))}
      {aguardando ? (
        <>
          <div style={{ marginTop: 8, padding: '6px 8px', borderRadius: 8, background: 'rgba(59,130,246,.16)', color: '#2563eb', fontWeight: 800, fontSize: 11.5, textAlign: 'center' }}>
            🔵 Conta fechada pelo garçom — aguardando o ADM liberar
          </div>
          {onAjustarTaxa && (
            <button type="button" onClick={() => onAjustarTaxa(comanda, !taxaAplicada)}
              style={{ marginTop: 6, width: '100%', padding: '7px 0', borderRadius: 8, cursor: 'pointer', fontWeight: 800, fontSize: 12,
                border: `1.5px solid ${taxaAplicada ? '#f59e0b' : '#16a34a'}`, background: 'transparent', color: taxaAplicada ? '#d97706' : '#16a34a' }}>
              {taxaAplicada ? '➖ Cliente não quer os 10% (tirar e reimprimir)' : '➕ Voltar os 10% (reimprimir)'}
            </button>
          )}
          {/* Reimprimir a conta na mão. A impressão automática da conta depende do
              gestor ENXERGAR o app FWC; quando ele não enxerga, ela não sai e ninguém
              percebe. Este botão não depende disso: tenta app → navegador. */}
          {onImprimirConta && (
            <button type="button" onClick={() => onImprimirConta(comanda)}
              style={{ marginTop: 6, width: '100%', padding: '8px 0', borderRadius: 8, cursor: 'pointer', fontWeight: 800, fontSize: 12.5,
                border: '1.5px solid #7c3aed', background: 'transparent', color: '#a78bfa' }}>
              🧾 Imprimir conta
            </button>
          )}
          {onConfirmarLiberar && (
            <button type="button" onClick={() => onConfirmarLiberar(comanda)}
              style={{ marginTop: 6, width: '100%', padding: '8px 0', borderRadius: 8, cursor: 'pointer', fontWeight: 800, fontSize: 12.5,
                border: 'none', background: '#2563eb', color: '#fff' }}>
              ✅ Confirmar pagamento e liberar mesa
            </button>
          )}
        </>
      ) : (
        onFecharConta && itens.length > 0 && (
          <button type="button" onClick={() => onFecharConta(comanda)}
            style={{ marginTop: 6, width: '100%', padding: '8px 0', borderRadius: 8, cursor: 'pointer', fontWeight: 800, fontSize: 12.5,
              border: 'none', background: '#7c3aed', color: '#fff' }}>
            💳 Fechar conta
          </button>
        )
      )}
    </div>
  )
}

// Modal de fechar conta da mesa pelo gestor
function ModalFecharConta({ comanda, taxaPct, onFechar, onConfirmar }) {
  useVoltarFecha(true, onFechar) // botão voltar do celular fecha esta janela
  const [forma, setForma] = useState('dinheiro')
  const [aplicarTaxa, setAplicarTaxa] = useState(true) // taxa de serviço vem marcada; desmarca se o cliente não quiser
  const [salvando, setSalvando] = useState(false)
  const itens = Array.isArray(comanda.comanda_itens) ? comanda.comanda_itens : []
  const subtotal = itens.reduce((s, it) => s + Number(it.preco_unitario ?? 0) * Number(it.quantidade ?? 1), 0)
  // Item de categoria isenta (couvert) fica fora da base da taxa (mig 0192).
  const taxa = calcularTaxa(itens, taxaPct, aplicarTaxa)
  const total = subtotal + taxa
  // Crédito e débito separados: cada um tem a taxa da maquineta dele (ver Caixa).
  const FORMAS = [['dinheiro', '💵 Dinheiro'], ['pix', '⚡ Pix'], ['credito', '💳 Crédito'], ['debito', '💳 Débito']]
  async function confirmar() {
    setSalvando(true)
    await onConfirmar({ comanda, forma, aplicarTaxa, total })
    setSalvando(false)
  }
  return (
    <div className="pp-modal-overlay" onClick={onFechar} style={{ zIndex: 130 }}>
      <div className="pp-modal" onClick={e => e.stopPropagation()} style={{ maxWidth: 380, width: '92vw' }}>
        <p className="pp-modal-titulo">Fechar conta · {rotuloComanda(comanda)}</p>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 5, fontSize: 13, marginBottom: 12 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between' }}><span>Subtotal</span><span>{fmt(subtotal)}</span></div>
          <label style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', cursor: 'pointer', gap: 8 }}>
            <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <input type="checkbox" checked={aplicarTaxa} onChange={e => setAplicarTaxa(e.target.checked)} />
              Taxa de serviço ({taxaPct}%)
            </span>
            <span>{fmt(taxa)}</span>
          </label>
          <div style={{ display: 'flex', justifyContent: 'space-between', fontWeight: 800, fontSize: 16, marginTop: 4 }}>
            <span>Total</span><span style={{ color: '#7c3aed' }}>{fmt(total)}</span>
          </div>
        </div>
        <div style={{ fontSize: 12, fontWeight: 700, marginBottom: 6, color: 'var(--text-muted)' }}>Forma de pagamento</div>
        <div style={{ display: 'flex', gap: 8, marginBottom: 16 }}>
          {FORMAS.map(([v, lbl]) => (
            <button key={v} type="button" onClick={() => setForma(v)} style={{
              flex: 1, padding: '8px 0', borderRadius: 8, cursor: 'pointer', fontWeight: 700, fontSize: 12.5,
              border: `1.5px solid ${forma === v ? '#16a34a' : 'var(--border, #2a2a3a)'}`,
              background: forma === v ? 'rgba(34,197,94,.12)' : 'transparent',
              color: forma === v ? '#16a34a' : 'var(--text)',
            }}>{lbl}</button>
          ))}
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <button type="button" onClick={onFechar} style={{ flex: '0 0 auto', padding: '0 16px', borderRadius: 10, border: '1px solid var(--border, #2a2a3a)', background: 'transparent', color: 'var(--text)', cursor: 'pointer' }}>Cancelar</button>
          <button type="button" onClick={confirmar} disabled={salvando} style={{ flex: 1, height: 44, borderRadius: 10, border: 'none', cursor: 'pointer', background: '#16a34a', color: '#fff', fontWeight: 800 }}>
            {salvando ? 'Fechando...' : `Fechar · ${fmt(total)}`}
          </button>
        </div>
      </div>
    </div>
  )
}

// Coluna do quadro
function Coluna({ titulo, cor, count, vazio, children }) {
  return (
    <div className="pp-col">
      <div className="pp-col-head" style={{ borderTopColor: cor }}>
        <span>{titulo}</span>
        <span className="pp-col-count" style={{ background: cor }}>{count}</span>
      </div>
      <div className="pp-col-body">
        {count === 0 ? <div className="pp-col-vazio">{vazio}</div> : children}
      </div>
    </div>
  )
}

// ── Conversa aberta (loja respondendo cliente) ──────────────
// FOTO E ÁUDIO DA CONVERSA (mig 0242).
//
// O arquivo fica num bucket PRIVADO — é foto de cliente: comprovante, receita,
// endereço, a casa dele. Então a tela pede um link assinado na hora de mostrar,
// e esse link vence sozinho. Sem isso a foto de um cliente ficaria numa URL
// pública que qualquer um com o endereço abriria.
//
// A mídia vive 24 horas. Passou disso, o arquivo já foi apagado pela faxina e
// a mensagem fica só com a marca ("📷 Foto") — quem precisa rever abre o
// WhatsApp, que é onde a conversa mora de verdade.
// PLAYER DE ÁUDIO no formato do WhatsApp (mig 0242).
//
// O <audio controls> do navegador não cabe na bolha: ele encolhe até virar um
// "⋯" com três pontinhos e SOME COM O BOTÃO DE PLAY. Quem atende olhava pra uma
// mensagem de áudio sem nenhum jeito óbvio de ouvir.
//
// Aqui é o desenho que todo mundo já conhece: bolinha de play, a onda do áudio
// e o tempo embaixo. Tocar é um toque, e dá pra pular pro meio clicando na onda.
function PlayerDeAudio({ url }) {
  const ref = useRef(null)
  const [tocando, setTocando] = useState(false)
  const [agora, setAgora] = useState(0)
  const [total, setTotal] = useState(0)
  // Áudio de cliente é quase sempre mais longo do que precisava ser. Acelerar é
  // o que faz ouvir 20 recados no movimento em vez de deixar pra depois — e
  // "depois" é quando o pedido some.
  const VELOCIDADES = [1, 1.5, 2]
  const [velocidade, setVelocidade] = useState(1)

  function trocarVelocidade() {
    const proxima = VELOCIDADES[(VELOCIDADES.indexOf(velocidade) + 1) % VELOCIDADES.length]
    setVelocidade(proxima)
    if (ref.current) ref.current.playbackRate = proxima
  }

  // A "onda" é decorativa — desenhar a real exigiria decodificar o áudio
  // inteiro, e o que importa aqui é ver o progresso. As alturas saem do próprio
  // endereço do arquivo pra cada áudio ter o seu desenho, sempre o mesmo.
  const barras = useMemo(() => {
    let semente = 0
    for (let i = 0; i < (url || '').length; i++) semente = (semente * 31 + url.charCodeAt(i)) % 100000
    return Array.from({ length: 34 }, (_, i) => {
      semente = (semente * 1103515245 + 12345) % 2147483648
      return 24 + ((semente >> (i % 8)) % 70)   // 24% a 94% da altura
    })
  }, [url])

  function alternar() {
    const a = ref.current
    if (!a) return
    if (a.paused) { a.play().catch(() => {}); } else { a.pause() }
  }

  function pularPara(e) {
    const a = ref.current
    if (!a || !total) return
    const cx = e.currentTarget.getBoundingClientRect()
    const fracao = Math.min(1, Math.max(0, (e.clientX - cx.left) / cx.width))
    a.currentTime = fracao * total
    setAgora(a.currentTime)
  }

  // Áudio de WhatsApp (ogg/opus) costuma vir SEM a duração no cabeçalho: o
  // navegador responde Infinity e a barra nunca anda. O empurrão pro fim força
  // ele a calcular, e aí a gente volta pro começo.
  function aoCarregar() {
    const a = ref.current
    if (!a) return
    if (a.duration === Infinity || Number.isNaN(a.duration)) {
      a.currentTime = 1e101
      const voltar = () => { a.currentTime = 0; setTotal(a.duration || 0); a.removeEventListener('timeupdate', voltar) }
      a.addEventListener('timeupdate', voltar)
    } else {
      setTotal(a.duration || 0)
    }
  }

  const mmss = (seg) => {
    const s2 = Math.max(0, Math.floor(seg || 0))
    return `${Math.floor(s2 / 60)}:${String(s2 % 60).padStart(2, '0')}`
  }
  const progresso = total ? agora / total : 0

  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 6, minWidth: 190 }}>
      <audio
        ref={ref} src={url} preload="metadata"
        onLoadedMetadata={aoCarregar}
        onDurationChange={aoCarregar}
        onTimeUpdate={e => setAgora(e.currentTarget.currentTime)}
        onPlay={e => { e.currentTarget.playbackRate = velocidade; setTocando(true) }}
        onPause={() => setTocando(false)}
        onEnded={() => { setTocando(false); setAgora(0) }}
        style={{ display: 'none' }}
      />
      <button
        type="button" onClick={alternar}
        aria-label={tocando ? 'Pausar áudio' : 'Ouvir áudio'}
        style={{
          flexShrink: 0, width: 34, height: 34, borderRadius: '50%', border: 'none',
          background: 'rgba(255,255,255,.16)', color: 'var(--text)', cursor: 'pointer',
          display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 0,
        }}
      >
        {tocando ? (
          <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <rect x="6" y="5" width="4" height="14" rx="1" />
            <rect x="14" y="5" width="4" height="14" rx="1" />
          </svg>
        ) : (
          <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <path d="M8 5.5v13a1 1 0 0 0 1.5.87l11-6.5a1 1 0 0 0 0-1.74l-11-6.5A1 1 0 0 0 8 5.5Z" />
          </svg>
        )}
      </button>

      <div style={{ flex: 1, minWidth: 0 }}>
        <div
          onClick={pularPara}
          style={{ display: 'flex', alignItems: 'center', gap: 2, height: 26, cursor: total ? 'pointer' : 'default' }}
        >
          {barras.map((altura, i) => (
            <span key={i} style={{
              flex: 1, height: `${altura}%`, borderRadius: 2, minWidth: 2,
              background: (i / barras.length) <= progresso ? '#60a5fa' : 'rgba(255,255,255,.30)',
              transition: 'background .15s',
            }} />
          ))}
        </div>
        <div style={{ fontSize: 10.5, opacity: .7, marginTop: 1 }}>
          {mmss(tocando || agora ? agora : total)}
        </div>
      </div>

      <button
        type="button" onClick={trocarVelocidade}
        title="Velocidade de reprodução"
        aria-label={`Velocidade ${String(velocidade).replace('.', ',')} vezes`}
        style={{
          flexShrink: 0, minWidth: 34, height: 22, padding: '0 7px', borderRadius: 11,
          border: 'none', cursor: 'pointer',
          background: velocidade === 1 ? 'rgba(255,255,255,.14)' : 'rgba(96,165,250,.28)',
          color: velocidade === 1 ? 'var(--text)' : '#93c5fd',
          fontSize: 11, fontWeight: 800, lineHeight: 1,
        }}
      >
        {String(velocidade).replace('.', ',')}×
      </button>
    </div>
  )
}

function MidiaDaMensagem({ path, tipo }) {
  const [url, setUrl] = useState(null)
  const [erro, setErro] = useState(false)

  useEffect(() => {
    if (!path) return
    let vivo = true
    supabase.storage.from('chat-midias').createSignedUrl(path, 60 * 60)
      .then(({ data, error }) => {
        if (!vivo) return
        if (error || !data?.signedUrl) setErro(true)
        else setUrl(data.signedUrl)
      })
    return () => { vivo = false }
  }, [path])

  if (erro) {
    return <div style={{ fontSize: 11.5, opacity: .7, marginTop: 4 }}>(não consegui abrir o arquivo)</div>
  }
  if (!url) {
    return <div style={{ fontSize: 11.5, opacity: .7, marginTop: 4 }}>carregando…</div>
  }
  if (tipo === 'audio') return <PlayerDeAudio url={url} />
  if (tipo === 'imagem') {
    return (
      <a href={url} target="_blank" rel="noopener noreferrer" style={{ display: 'block', marginTop: 6 }}>
        <img src={url} alt="Foto enviada pelo cliente" loading="lazy"
          style={{ maxWidth: '100%', maxHeight: 260, borderRadius: 8, display: 'block' }} />
      </a>
    )
  }
  return (
    <a href={url} target="_blank" rel="noopener noreferrer"
      style={{ display: 'inline-block', marginTop: 6, fontSize: 12, color: '#60a5fa', textDecoration: 'underline' }}>
      abrir arquivo
    </a>
  )
}

// "558487417625" → "(84) 8741-7625". O cadastro da loja guarda o número no
// formato daqui, sem o 55 do país — é assim que ele aparece em Clientes e é
// assim que quem atende reconhece a pessoa.
//
// Número de 10 dígitos (o WhatsApp entrega muito celular sem o 9 migratório)
// fica com 10 mesmo: inventar o 9 é chutar um telefone que pode não existir, e
// o sistema todo casa cliente pelos 8 últimos dígitos de qualquer jeito.
function telefoneBonito(phone) {
  const bruto = String(phone ?? '')
  const d = bruto.replace(/\D/g, '')
  const local = d.startsWith('55') ? d.slice(2) : d
  // Não é telefone (o app e a loja online identificam o cliente por id): devolve
  // do jeito que veio — tirar as letras de um id deixaria um número sem sentido.
  if (local.length !== 10 && local.length !== 11) return bruto
  const meio = local.length === 11 ? local.slice(2, 7) : local.slice(2, 6)
  const fim  = local.length === 11 ? local.slice(7)    : local.slice(6)
  return `(${local.slice(0, 2)}) ${meio}-${fim}`
}

// ── Cadastrar o cliente sem sair da conversa ────────────────────────────────
//
// O número já está aqui na tela: o que falta é o nome. Antes, pra registrar
// quem estava falando, quem atende tinha que sair da conversa, abrir Clientes,
// copiar o número e digitar tudo de novo — na correria ninguém faz, e a caixa
// segue cheia de "558487417625" no lugar de gente. Cadastrado, o nome passa a
// aparecer na lista, no pedido e no fiado.
function CadastroRapidoNoChat({ empresaId, telefone, onNomeDoCliente }) {
  const [cliente, setCliente]   = useState(null)   // já existe? {id, nome}
  const [aberto, setAberto]     = useState(false)
  const [nome, setNome]         = useState('')
  const [salvando, setSalvando] = useState(false)
  const [erro, setErro]         = useState(null)

  const digitos = String(telefone ?? '').replace(/\D/g, '')
  const chave = digitos.slice(-8)

  // Já tem cadastro? O casamento é pelos 8 últimos dígitos — o WhatsApp entrega
  // o número com o 55 e às vezes com um 9 que o cadastro não tem. Comparar
  // inteiro faria a tela oferecer "cadastrar" pra cliente antigo, e o upsert
  // (que casa por número exato) criaria a segunda ficha da mesma pessoa.
  useEffect(() => {
    let vivo = true
    setCliente(null); setAberto(false); setErro(null); setNome('')
    if (!empresaId || chave.length < 8) return
    ;(async () => {
      const { data } = await supabase.from('clientes')
        .select('id, nome, telefone')
        .eq('empresa_id', empresaId).ilike('telefone', `%${chave}`)
        .order('created_at', { ascending: false }).limit(1).maybeSingle()
      if (!vivo || !data) return
      setCliente(data)
      // A conversa pode ter nascido antes do cadastro: o nome já existe, só não
      // tinha chegado nas mensagens.
      if (data.nome) onNomeDoCliente?.(data.nome, false)
    })()
    return () => { vivo = false }
    // onNomeDoCliente muda a cada render do pai; entrar aqui refaria a consulta
    // sem parar.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [empresaId, chave])

  async function salvar() {
    const n = nome.trim()
    if (!n || salvando) return
    setSalvando(true); setErro(null)
    try {
      const { data: id, error } = await supabase.rpc('upsert_cliente_loja', {
        p_empresa_id: empresaId, p_nome: n, p_telefone: telefoneBonito(digitos),
        p_email: '', p_cep: '', p_endereco: '', p_numero: '', p_complemento: '',
        p_bairro: '', p_cidade: '', p_estado: '',
      })
      if (error) throw error
      setCliente({ id, nome: n })
      setAberto(false)
      onNomeDoCliente?.(n, true)
    } catch (e) {
      setErro(e?.message ?? 'não deu pra salvar')
    }
    setSalvando(false)
  }

  // Conversa do app/loja online não tem telefone na chave — lá o cliente já
  // entrou com conta.
  if (chave.length < 8) return null

  if (cliente) {
    return (
      <span
        title={`${cliente.nome || 'Cliente'} já está no cadastro da loja`}
        style={{
          marginLeft: 'auto', flexShrink: 0, fontSize: 10, fontWeight: 700,
          padding: '3px 8px', borderRadius: 20, whiteSpace: 'nowrap',
          background: 'rgba(34,197,94,.15)', color: '#4ade80', border: '1px solid rgba(34,197,94,.4)',
        }}
      >✓ cadastrado</span>
    )
  }

  return (
    <>
      <button
        type="button"
        onClick={() => setAberto(v => !v)}
        title={`Salvar ${telefoneBonito(digitos)} nos clientes da loja`}
        style={{
          marginLeft: 'auto', flexShrink: 0, cursor: 'pointer',
          fontSize: 11, fontWeight: 800, padding: '5px 10px', borderRadius: 20,
          whiteSpace: 'nowrap', border: '1.5px solid #7c3aed',
          background: aberto ? '#7c3aed' : 'rgba(124,58,237,.15)',
          color: aberto ? '#fff' : '#a78bfa',
        }}
      >＋ Cadastrar cliente</button>

      {aberto && (
        <div style={{ flexBasis: '100%', display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', marginTop: 8 }}>
          <input
            autoFocus
            value={nome}
            onChange={e => setNome(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') salvar(); if (e.key === 'Escape') setAberto(false) }}
            placeholder={`Nome de quem usa o ${telefoneBonito(digitos)}`}
            style={{
              flex: 1, minWidth: 160, padding: '8px 11px', borderRadius: 8, fontSize: 14,
              border: '1.5px solid var(--border, #2a2a3a)', background: 'var(--bg, #0f0f1a)',
              color: 'var(--text)', outline: 'none',
            }}
          />
          <button
            type="button" onClick={salvar} disabled={salvando || !nome.trim()}
            style={{
              padding: '8px 14px', borderRadius: 8, border: 'none', fontSize: 13, fontWeight: 800,
              cursor: salvando || !nome.trim() ? 'default' : 'pointer',
              background: nome.trim() ? '#22c55e' : 'rgba(148,163,184,.2)',
              color: nome.trim() ? '#fff' : 'var(--text-muted)',
            }}
          >{salvando ? 'Salvando...' : 'Salvar'}</button>
          <button
            type="button" onClick={() => setAberto(false)}
            style={{
              padding: '8px 10px', borderRadius: 8, cursor: 'pointer', fontSize: 13,
              border: '1px solid var(--border, #2a2a3a)', background: 'transparent', color: 'var(--text-muted)',
            }}
          >Cancelar</button>
          {erro && <div style={{ flexBasis: '100%', fontSize: 11.5, color: '#f87171' }}>Não deu pra salvar: {erro}</div>}
        </div>
      )}
    </>
  )
}

function ChatConversa({ thread, texto, onTexto, enviando, onEnviar, onVoltar, canalLabel, aviso, empresaId, empresa, onEscolherProduto, botPausado, onDevolverAoRobo, onPausarRobo, sacola, onQtdSacola, onQtdDiretaSacola, onAvulsoSacola, onEditarSacola, onObsSacola, onEnviarSacola, enviandoSacola, onAbrirSacola, onFinalizarPedido, salvandoPedido, onPedirLocalizacao, onUsarLocalizacao, onUsarEndereco, onNomeDoCliente, cadastroVersao, pinChat, enderecoRobo, onEnviarCategoria, enviandoCategoria, roboLigado }) {
  const g = useTelaGrande()
  const corpoRef = useRef(null)
  const campoRef = useRef(null)
  // No celular a sacola + o "fechar pedido" abriam empilhados embaixo da
  // conversa e empurravam as mensagens até não sobrar nada: quem estava
  // atendendo ficava preso numa tela de formulário, sem caminho de volta.
  // Agora é gaveta: abre no botão, fecha no botão, e a conversa nunca some.
  const [sacolaAberta, setSacolaAberta] = useState(false)
  // Sempre no fim da conversa. Rola só a caixa das mensagens: scrollIntoView
  // puxava a gaveta inteira junto.
  useEffect(() => {
    const el = corpoRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [thread.msgs.length, thread.cliente_ref])
  // Trocou de conversa: a gaveta da anterior não fica aberta na nova.
  useEffect(() => { setSacolaAberta(false) }, [thread.cliente_ref])
  // Entrou o primeiro item por fora (o robô transferiu com produto, a busca do
  // chamado): a gaveta abre sozinha — senão o item cai num lugar que ninguém vê.
  const nItens = sacola?.length ?? 0
  const antesItens = useRef(nItens)
  useEffect(() => {
    if (!g && antesItens.current === 0 && nItens > 0) setSacolaAberta(true)
    antesItens.current = nItens
  }, [nItens, g])
  // A caixa de escrever cresce com o texto (até 5 linhas) e volta ao tamanho
  // de uma linha quando o texto some (depois de enviar).
  useEffect(() => {
    const el = campoRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, 120)}px`
  }, [texto])
  // Separador de dia e "rabinho" na primeira bolha de cada sequência. Robô e
  // atendente contam como lados diferentes: trocou quem falou, ganha rabinho.
  const bolhas = useMemo(
    () => agruparBolhas(thread.msgs, m => (m.remetente === 'loja' ? (m.bot ? 'robo' : 'loja') : 'cliente')),
    [thread.msgs],
  )
  const tituloConversa = thread.cliente_nome || telefoneBonito(thread.cliente_ref) || 'Cliente'

  return (
    <div className="atw atw-emb atw-emb-conv">
      {/* Cabeçalho da conversa. A seta de voltar só existe no celular: no
          computador a lista fica sempre ao lado. */}
      <div className="atw-head">
        {!g && (
          <button type="button" className="atw-icone" onClick={onVoltar} aria-label="Voltar pra lista">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 11H7.83l5.59-5.59L12 4l-8 8 8 8 1.41-1.41L7.83 13H20v-2z" /></svg>
          </button>
        )}
        <span className="atw-avatar p" style={{ background: corAvatar(thread.cliente_ref) }}>{inicialDe(tituloConversa)}</span>
        <div className="atw-conv-info">
          <div className="atw-conv-nome">{tituloConversa}</div>
          <div className="atw-conv-sub">
            {canalLabel}{thread.cliente_nome && thread.canal === 'whatsapp' ? ` · ${telefoneBonito(thread.cliente_ref)}` : ''}
          </div>
        </div>
      </div>

      {/* O número já está aqui — falta o nome pra virar cliente da loja. Fica numa
          faixa própria (o chip roxo não lê bem em cima do verde) e some sozinha
          quando não tem nada pra mostrar. */}
      <div className="atw-faixa">
        <CadastroRapidoNoChat
          empresaId={empresaId}
          telefone={thread.canal === 'whatsapp' ? thread.cliente_ref : null}
          onNomeDoCliente={onNomeDoCliente}
        />
      </div>

      {/* Mensagens. O minHeight é o que garante que a conversa continue à vista
          mesmo com a gaveta da sacola aberta no celular. */}
      <div className="atw-corpo" ref={corpoRef} style={g ? undefined : { minHeight: 110 }}>
        {bolhas.map(({ m, novoDia, cauda }) => {
          const daLoja = m.remetente === 'loja'
          const doRobo = daLoja && m.bot
          return (
            <Fragment key={m.id}>
              {novoDia && <div className="atw-dia"><span>{diaRotulo(m.created_at)}</span></div>}
              {/* Duas cores, um significado só, igual à tela de Mensagens do
                  portal: ROXO é o robô, VERDE é você. */}
              <div className={`atw-linha ${daLoja ? 'out' : 'in'}${doRobo ? ' robo' : ''}${cauda ? ' cauda' : ''}`}>
                <div className="atw-bub">
                  {doRobo && <div className="atw-robo-rotulo">🤖 Robô</div>}
                  {/* Localização que o cliente mandou (mig 0238): o ponto exato
                      da casa dele. Vale mais que qualquer endereço digitado —
                      aqui ele vira endereço + pino com um clique. */}
                  {m.lat != null && m.lng != null ? (
                    <div>
                      <div style={{ fontWeight: 700, marginBottom: 4 }}>📍 Localização enviada</div>
                      <a href={`https://www.google.com/maps?q=${m.lat},${m.lng}`} target="_blank" rel="noopener noreferrer">
                        abrir no mapa
                      </a>
                      {onUsarLocalizacao && (
                        <button type="button" className="atw-bub-acao"
                          onClick={() => onUsarLocalizacao({ lat: Number(m.lat), lng: Number(m.lng) })}>
                          Usar como endereço do cliente
                        </button>
                      )}
                    </div>
                  ) : m.texto}
                  {/* Endereço escrito na conversa: um clique leva pro "Fechar o
                      pedido". O mais novo já entra sozinho; o botão serve pra
                      escolher outro (o cliente corrigiu, mandou dois). */}
                  {!doRobo && m.lat == null && onUsarEndereco && (() => {
                    const end = enderecoDoTexto(m.texto)
                    return end && (
                      <button type="button" className="atw-bub-acao" onClick={() => onUsarEndereco(end)}>
                        📍 Usar como endereço da entrega
                      </button>
                    )
                  })()}
                  {m.midia_path && (
                    <MidiaDaMensagem path={m.midia_path} tipo={m.midia_tipo} />
                  )}
                  <span className="atw-meta"><span>{horaCurta(m.created_at)}</span></span>
                </div>
              </div>
            </Fragment>
          )
        })}
      </div>

      {/* Entre as mensagens e a caixa de escrever: aviso de envio, robô, ações e
          a gaveta da sacola. Some sozinho quando está vazio. */}
      <div className="atw-acoes">
        {/* Saiu no WhatsApp ou não? Quem está atendendo precisa saber ANTES de
            achar que avisou o cliente e tocar o pedido pra frente. */}
        {aviso && (
          <div style={{
            fontSize: 12, fontWeight: 600, padding: '6px 9px', borderRadius: 8, marginTop: 6,
            background: aviso.ok ? 'rgba(34,197,94,.12)' : 'rgba(234,179,8,.14)',
            color: aviso.ok ? '#16a34a' : '#b45309',
          }}>{aviso.txt}</div>
        )}

        {/* O robô está fora desta conversa porque alguém assumiu. Fica dito em
            uma linha; o botão de devolver desceu pra barra de ações. */}
        {botPausado && roboLigado && (
          <div style={{
            marginTop: 8, padding: '6px 10px', borderRadius: 8,
            background: 'rgba(124,58,237,.10)', border: '1px solid rgba(124,58,237,.35)',
            fontSize: 12, color: 'var(--text-muted)', lineHeight: 1.4,
          }}>
            🤖 O robô está calado nesta conversa — quem responde é você.
          </div>
        )}

        {/* No PC a sacola mora NO PAINEL AO LADO (ver PainelSacola): montar
            carrinho embaixo das mensagens empurra a conversa pra cima e o
            atendente perde de vista o que o cliente pediu. Aqui fica só o botão
            que abre. No celular não cabem dois painéis — lá continua embaixo. */}
        {/* BARRA DE AÇÕES — os botões numa linha só. Empilhados, eles empurravam a
            conversa pra cima e comiam faixas da tela; lado a lado sobra espaço
            pras mensagens. No celular quebram pra linha de baixo sozinhos. */}
        {(empresaId || roboLigado || onPedirLocalizacao) && (
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 8 }}>
            {empresaId && (
              <button type="button" onClick={g ? onAbrirSacola : () => setSacolaAberta(v => !v)}
                style={{
                  flex: '1 1 140px', padding: g ? '10px 10px' : '9px 8px', borderRadius: 10, cursor: 'pointer',
                  fontSize: g ? 13.5 : 12, fontWeight: 700, lineHeight: 1.2,
                  border: `1px ${sacola?.length ? 'solid' : 'dashed'} ${sacola?.length ? 'rgba(34,197,94,.6)' : 'var(--border, #2a2a3a)'}`,
                  background: sacola?.length ? 'rgba(34,197,94,.10)' : 'transparent',
                  color: sacola?.length ? '#22c55e' : 'var(--text-muted)',
                }}>
                {!g && sacolaAberta
                  ? '🛒 Fechar a sacola'
                  : sacola?.length ? `🛒 Sacola (${sacola.length})` : '🛒 Montar sacola'}
              </button>
            )}

            {onPedirLocalizacao && thread.canal === 'whatsapp' && (
              <button type="button" onClick={onPedirLocalizacao} disabled={enviando}
                title="Pede o pininho do WhatsApp — endereço ditado erra número, o ponto não erra nada"
                style={{
                  flex: '1 1 140px', padding: g ? '10px 10px' : '9px 8px', borderRadius: 10,
                  border: '1px dashed var(--border, #2a2a3a)', background: 'transparent',
                  color: 'var(--text-muted)', fontSize: g ? 13.5 : 12, fontWeight: 700,
                  lineHeight: 1.2, cursor: 'pointer',
                }}>
                📍 Pedir localização
              </button>
            )}

            {/* Pausar sem sair do gestor (antes só dava pelo Portal → Conversas).
                Pausa de vez, até alguém devolver: quem aperta aqui decidiu
                atender essa pessoa na mão. */}
            {/* Conversa que começou na Loja Online e continuou no WhatsApp fica
                com o canal da primeira (lojaonline), mas o robô fala nela. Vale
                o robô ter falado, não o canal. */}
            {!botPausado && roboLigado && onPausarRobo
              && (thread.canal === 'whatsapp' || (thread.msgs ?? []).some(m => m.bot)) && (
              <button type="button" onClick={onPausarRobo}
                title="O robô para de responder este cliente até você devolver a conversa"
                style={{
                  flex: '1 1 140px', padding: g ? '10px 10px' : '9px 8px', borderRadius: 10, cursor: 'pointer',
                  fontSize: g ? 13.5 : 12, fontWeight: 700, lineHeight: 1.2,
                  border: '1px dashed rgba(245,158,11,.6)', background: 'transparent', color: '#f59e0b',
                }}>
                ⏸️ Pausar robô
              </button>
            )}

            {botPausado && roboLigado && (
              <button type="button" onClick={onDevolverAoRobo}
                title="O robô volta a responder este cliente e continua de onde parou"
                style={{
                  flex: '1 1 140px', padding: g ? '10px 10px' : '9px 8px', borderRadius: 10, cursor: 'pointer',
                  fontSize: g ? 13.5 : 12, fontWeight: 700, lineHeight: 1.2,
                  border: '1px solid rgba(124,58,237,.6)', background: 'rgba(124,58,237,.18)', color: '#a78bfa',
                }}>
                🤖 Devolver pro robô
              </button>
            )}
          </div>
        )}

        {/* GAVETA DA SACOLA (só no celular). Rola dentro dela mesma e nunca passa
            de 58% da tela — o resto continua sendo a conversa. A volta fica
            grudada no topo: de qualquer ponto da gaveta dá pra sair. */}
        {!g && empresaId && sacolaAberta && (
          <div style={{
            marginTop: 8, paddingTop: 8, borderTop: '1px solid var(--border, #2a2a3a)',
            maxHeight: '58vh', overflowY: 'auto',
          }}>
            <button type="button" onClick={() => setSacolaAberta(false)}
              style={{
                position: 'sticky', top: 0, zIndex: 2, width: '100%', marginBottom: 8,
                padding: '9px 10px', borderRadius: 10, cursor: 'pointer',
                border: '1px solid var(--border, #2a2a3a)', background: 'var(--card, #14141f)',
                color: 'var(--text)', fontSize: 12.5, fontWeight: 700,
              }}>
              ‹ Voltar pra conversa
            </button>

            <BuscaProdutoNoChat empresaId={empresaId} onEscolher={onEscolherProduto} onAvulso={onAvulsoSacola}
              onEnviarCategoria={onEnviarCategoria} enviandoCategoria={enviandoCategoria} />

            {sacola?.length > 0 && (
              <>
                <SacolaNoChat
                  roboLigado={roboLigado}
                  itens={sacola}
                  onQtd={onQtdSacola}
                  onQtdDireta={onQtdDiretaSacola}
                  onRemover={idx => onQtdSacola(idx, -999)}
                  onEditar={onEditarSacola}
                  onObs={onObsSacola}
                  // Mandou a lista pro cliente: a gaveta sai da frente sozinha,
                  // porque o passo seguinte é ler o que ele responde.
                  onEnviar={() => Promise.resolve(onEnviarSacola?.()).then(() => setSacolaAberta(false))}
                  enviando={enviandoSacola}
                />
                <FecharPedidoNoChat
                  key={thread.cliente_ref}
                  empresa={empresa}
                  telefone={thread.cliente_ref}
                  nomeThread={thread.cliente_nome}
                  itens={sacola}
                  onFinalizar={onFinalizarPedido}
                  salvando={salvandoPedido}
                  cadastroVersao={cadastroVersao}
                  pinChat={pinChat}
                  enderecoRobo={enderecoRobo}
                />
              </>
            )}
          </div>
        )}
      </div>

      {/* Caixa de resposta: arredondada, cresce com o texto, botão redondo. */}
      <div className="atw-rodape">
        <div className="atw-compor">
          <textarea
            ref={campoRef}
            className="atw-campo"
            value={texto}
            onChange={e => onTexto(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); onEnviar() } }}
            placeholder="Escreva uma mensagem"
            rows={1}
          />
          <button type="button" className="atw-enviar" onClick={onEnviar}
            disabled={!texto.trim() || enviando} aria-label="Enviar">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2.01 21 23 12 2.01 3 2 10l15 2-15 2z" /></svg>
          </button>
        </div>
      </div>
    </div>
  )
}

// PC ou celular? No celular a gaveta ocupa a tela inteira e o desenho
// apertado é o certo. No monitor sobra espaço dos dois lados, e aí 480px de
// largura com letra 13 vira uma conversa que ninguém consegue ler o dia todo.
function useTelaGrande() {
  const [grande, setGrande] = useState(
    () => typeof window !== 'undefined' && window.innerWidth >= 1024,
  )
  useEffect(() => {
    const mq = window.matchMedia('(min-width: 1024px)')
    const ver = e => setGrande(e.matches)
    mq.addEventListener('change', ver)
    return () => mq.removeEventListener('change', ver)
  }, [])
  return grande
}

// Busca de produto DENTRO da conversa. Quando o robô transfere ("não achei
// Galioto"), o atendente precisa do nome e do preço certos sem sair da tela — e
// o nome que ele mandar é o que o robô vai ler pra reconhecer o produto quando
// voltar. Escrito de cabeça, sai errado; daqui, sai do cadastro.
// Uma linha de produto — a mesma na busca por nome e na lista da categoria.
// Separada porque o preço com faixa de atacado tem que sair IGUAL nas duas: se
// a busca mostra "10+ R$ 2,50" e a categoria não, o atendente combina um preço
// e o sistema cobra outro.
function LinhaProdutoNoChat({ p, g, onEscolher, semCategoria = false }) {
  return (
    <button type="button" onClick={() => onEscolher(p)}
      style={{
        textAlign: 'left', cursor: 'pointer', padding: g ? '11px 13px' : '7px 9px', borderRadius: 9,
        border: '1px solid var(--border, #2a2a3a)', background: 'transparent',
      }}>
      <div style={{ fontSize: g ? 16.5 : 13, fontWeight: 700, color: 'var(--text)' }}>{p.nome}</div>
      <div style={{ fontSize: g ? 14 : 11.5, color: 'var(--text-muted)' }}>
        {Number(p.preco) > 0 ? `R$ ${Number(p.preco).toFixed(2).replace('.', ',')}` : 'sob consulta'}
        {/* O degrau do atacado já na lista, igual à tela de Vender: o
            atendente vê que existe preço melhor antes de bater a
            quantidade. */}
        {menorFaixa(p.faixas_preco)
          ? <span style={{ color: '#22c55e', fontWeight: 700 }}> · {menorFaixa(p.faixas_preco).qtd_min}+ R$ {Number(menorFaixa(p.faixas_preco).preco).toFixed(2).replace('.', ',')}</span>
          : null}
        {!semCategoria && p.categoria ? ` · ${p.categoria}` : ''}
      </div>
    </button>
  )
}

function BuscaProdutoNoChat({ empresaId, onEscolher, onAvulso, semBotao = false, onEnviarCategoria, enviandoCategoria = false }) {
  const g = useTelaGrande()
  const [termo, setTermo] = useState('')
  const [itens, setItens] = useState([])
  const [buscando, setBuscando] = useState(false)
  const [aberto, setAberto] = useState(false)
  const [avulsoPreco, setAvulsoPreco] = useState('')
  // Cardápio por categoria, pra quem NÃO sabe o nome do produto. Digitar só
  // serve pra quem já conhece o cardápio de cor; quem está aprendendo (ou o
  // cliente que pergunta "o que vocês têm de picolé?") ficava travado na frente
  // de um campo vazio.
  const [cats, setCats] = useState([])
  const [catAberta, setCatAberta] = useState(null)
  const [carregandoCats, setCarregandoCats] = useState(true)

  useEffect(() => {
    if (!empresaId) return
    let vivo = true
    ;(async () => {
      try {
        const { produtos, ordemCategorias } = await carregarCatalogoCompleto(empresaId)
        if (!vivo) return
        const grupos = new Map()
        for (const p of (produtos ?? [])) {
          // Mesmo filtro do RPC de busca: pausado não entra, nem o que não vende
          // online (aqui a atendente monta pedido pelo WhatsApp do cliente).
          if (p.ativo === false || p.disponivel_delivery === false || p.vende_online === false) continue
          const cat = String(p.categoria ?? '').trim() || 'Sem categoria'
          if (!grupos.has(cat)) grupos.set(cat, [])
          // `preco` é o nome que o resto da sacola espera (a busca vem do RPC
          // com esse campo); o catálogo traz como preco_venda.
          grupos.get(cat).push({ ...p, preco: Number(p.preco_venda ?? 0) })
        }
        const pos = c => (c === 'Sem categoria'
          ? Number.MAX_SAFE_INTEGER
          : (ordemCategorias?.[c] ?? Number.MAX_SAFE_INTEGER - 1))
        setCats([...grupos.entries()]
          .map(([categoria, produtos]) => ({ categoria, produtos }))
          .sort((a, b) => (pos(a.categoria) - pos(b.categoria)) || a.categoria.localeCompare(b.categoria, 'pt-BR')))
      } catch { /* sem cardápio: a busca por nome continua valendo */ }
      if (vivo) setCarregandoCats(false)
    })()
    return () => { vivo = false }
  }, [empresaId])

  // Vender o que não está cadastrado: o nome é o que ele acabou de digitar na
  // busca, e o preço ele informa. Vai pra sacola como qualquer outro item.
  function addAvulso() {
    const nome = termo.trim()
    const v = Number(String(avulsoPreco).replace(',', '.'))
    if (!nome || !(v > 0)) return
    onAvulso({ produto_id: null, nome, preco: v, qtd: 1 })
    setAvulsoPreco('')
    setTermo('')
    setItens([])
  }

  async function buscar(q) {
    const t = q.trim()
    if (t.length < 3) { setItens([]); return }
    setBuscando(true)
    // Mesma busca do robô (migs 0227/0232/0233): sem acento, casa categoria e
    // perdoa erro de digitação — "heinekem" acha "HEINEKEN".
    const { data } = await supabase.rpc('buscar_produto_nome', {
      p_empresa: empresaId, p_termo: t, p_limite: 12,
    })
    setItens(Array.isArray(data) ? data : [])
    setBuscando(false)
  }

  if (!aberto && !semBotao) {
    return (
      <button type="button" onClick={() => setAberto(true)}
        style={{
          marginTop: 8, width: '100%', padding: g ? '12px 14px' : '8px 10px', borderRadius: 10,
          cursor: 'pointer', fontSize: g ? 15.5 : 12.5, fontWeight: 700,
          border: '1px dashed var(--border, #2a2a3a)', background: 'transparent', color: 'var(--text-muted)',
        }}>🔍 Buscar produto no cardápio</button>
    )
  }

  return (
    <div style={{ marginTop: 6, border: '1px solid var(--border, #2a2a3a)', borderRadius: 10, padding: 8 }}>
      <div style={{ display: 'flex', gap: 6 }}>
        <input
          autoFocus
          value={termo}
          onChange={e => { setTermo(e.target.value); buscar(e.target.value) }}
          placeholder="Nome do produto (ex.: galioto, coca 2l)"
          style={{
            flex: 1, padding: g ? '13px 15px' : '7px 10px', borderRadius: 9, fontSize: g ? 16 : 13,
            border: '1px solid var(--border, #2a2a3a)', background: 'var(--bg, #0f0f1a)', color: 'var(--text)',
          }}
        />
        <button type="button" onClick={() => { setAberto(false); setTermo(''); setItens([]) }}
          style={{ padding: '0 10px', borderRadius: 8, border: 'none', background: 'transparent', color: 'var(--text-muted)', cursor: 'pointer' }}>×</button>
      </div>

      {termo.trim().length >= 3 && (
        <div style={{ marginTop: 6, maxHeight: g ? 340 : 200, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: g ? 6 : 4 }}>
          {buscando && <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>Procurando…</div>}
          {!buscando && itens.length === 0 && (
            <div style={{ fontSize: 12, color: 'var(--text-muted)', lineHeight: 1.5 }}>
              Nada com esse nome no cardápio.<br />
              Se a loja tem o produto e ele não está cadastrado, cadastre no <strong>Catálogo</strong> — depois é só buscar aqui de novo.
            </div>
          )}
          {/* Não achou porque a loja não cadastrou? A venda não pode morrer
              por isso: nome (o que ele digitou) + preço, e o item entra na
              sacola igual aos outros. */}
          <div style={{ display: 'flex', gap: 5, marginTop: 2, marginBottom: 2 }}>
            <input value={avulsoPreco} onChange={e => setAvulsoPreco(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter') addAvulso() }}
              placeholder="R$"
              style={{ width: g ? 90 : 66, padding: g ? '10px 12px' : '6px 8px', borderRadius: 8, fontSize: g ? 14.5 : 12, border: '1px solid #f59e0b', background: 'var(--bg, #0f0f1a)', color: 'var(--text)' }} />
            <button type="button" onClick={addAvulso}
              style={{ flex: 1, padding: g ? '10px 12px' : '6px 8px', borderRadius: 8, cursor: 'pointer', fontSize: g ? 13.5 : 11.5, fontWeight: 700,
                       border: '1px solid #f59e0b', background: 'rgba(245,158,11,.12)', color: '#f59e0b' }}>
              + Vender &quot;{termo.trim()}&quot; mesmo sem cadastro
            </button>
          </div>

          {itens.map(p => <LinhaProdutoNoChat key={p.id} p={p} g={g} onEscolher={onEscolher} />)}
        </div>
      )}

      {/* Sem nada digitado: o cardápio inteiro, fechado por categoria. Uma
          aberta por vez — abrir a segunda fecha a primeira, senão numa loja de
          15 categorias a coluna vira uma rolagem sem fim e some com a sacola. */}
      {termo.trim().length < 3 && (
        <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 4 }}>
          <div style={{ fontSize: 10.5, fontWeight: 800, letterSpacing: .4, color: 'var(--text-muted)', marginBottom: 2 }}>
            OU ESCOLHA PELA CATEGORIA
          </div>
          {carregandoCats && cats.length === 0 && (
            <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>Carregando o cardápio…</div>
          )}
          {!carregandoCats && cats.length === 0 && (
            <div style={{ fontSize: 12, color: 'var(--text-muted)', lineHeight: 1.5 }}>
              Nenhum produto no cardápio ainda. Cadastre no <strong>Catálogo</strong>.
            </div>
          )}
          {cats.map(c => {
            const abertaCat = catAberta === c.categoria
            return (
              <div key={c.categoria}>
                <button type="button"
                  onClick={() => setCatAberta(abertaCat ? null : c.categoria)}
                  style={{
                    width: '100%', display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                    gap: 8, textAlign: 'left', cursor: 'pointer',
                    padding: g ? '10px 12px' : '8px 10px', borderRadius: 9,
                    border: `1px solid ${abertaCat ? 'rgba(124,58,237,.6)' : 'var(--border, #2a2a3a)'}`,
                    background: abertaCat ? 'rgba(124,58,237,.12)' : 'transparent',
                    color: abertaCat ? '#a78bfa' : 'var(--text)',
                    fontSize: g ? 15 : 12.5, fontWeight: 700,
                  }}>
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {abertaCat ? '▾' : '▸'} {c.categoria}
                  </span>
                  <span style={{ flexShrink: 0, fontSize: 11, fontWeight: 800, color: 'var(--text-muted)' }}>
                    {c.produtos.length}
                  </span>
                </button>
                {abertaCat && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: g ? 6 : 4, margin: '4px 0 6px 10px' }}>
                    {/* A categoria inteira na conversa, igual à lista de sabores
                        do produto: "o que vocês têm de picolé?" é uma pergunta
                        só, e a resposta não pode ser o atendente digitando 15
                        nomes com preço na mão. */}
                    {onEnviarCategoria && (
                      <button type="button"
                        onClick={() => onEnviarCategoria(c.categoria, c.produtos)}
                        disabled={enviandoCategoria}
                        title={`Manda os ${c.produtos.length} itens de ${c.categoria} com preço na conversa do cliente`}
                        style={{
                          padding: g ? '9px 12px' : '7px 10px', borderRadius: 8, cursor: enviandoCategoria ? 'wait' : 'pointer',
                          fontSize: g ? 13.5 : 11.5, fontWeight: 700, textAlign: 'left',
                          border: '1px solid rgba(124,58,237,.55)', background: 'rgba(124,58,237,.12)', color: '#a78bfa',
                        }}>
                        {enviandoCategoria ? 'enviando…' : `📤 Mandar os ${c.produtos.length} no chat`}
                      </button>
                    )}
                    {c.produtos.map(p => <LinhaProdutoNoChat key={p.id} p={p} g={g} onEscolher={onEscolher} semCategoria />)}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

/**
 * Preço da linha da sacola pra essa quantidade — a mesma conta da tela de
 * Vender e da Loja Online.
 *
 * Sem isto, 10 picolés de R$ 1,50 fechavam R$ 15,00 na conversa mesmo com a
 * faixa "a partir de 10 sai a R$ 0,65" cadastrada: o atendente mandava pro
 * cliente um preço que a loja não cobra em lugar nenhum.
 *
 * Item fora do cardápio não tem faixa nenhuma: vale o preço que o atendente
 * digitou, e ninguém mexe nele.
 */
function precoSacola(item, qtd) {
  if (item?.precoBase == null) return Number(item?.preco || 0)
  const base = Number(item.precoBase) || 0
  const p = precoPorQuantidade(base, item.faixas_preco, qtd, item.preco_promocional)
  // A faixa só vale se for MENOR: preço combinado à parte não sobe por causa
  // do atacado. O adicional dos complementos entra por fora — a faixa é do
  // produto, não do que foi montado em cima dele.
  return Math.min(p, base) + Number(item.adicionalUnit || 0)
}

// Sacola montada pelo ATENDENTE, dentro da conversa.
//
// Nasce do caso que o robô não resolve: o cliente pediu algo que não está no
// cardápio. A tela de balcão não serve aqui — ela cobre a conversa, e não tem
// como jogar o que está nela pra dentro do chat. Então a sacola mora aqui: o
// atendente acha o produto (ou digita um que não está cadastrado), monta, e um
// botão só manda a lista pro cliente E entrega o carrinho pro robô terminar
// endereço e pagamento. A parte chata fica com a gente; a fácil, com o robô.
function SacolaNoChat({ itens, onQtd, onQtdDireta, onRemover, onEditar, onObs, onEnviar, enviando, roboLigado = false }) {
  const g = useTelaGrande()
  const total = itens.reduce((s, i) => s + Number(i.preco) * Number(i.qtd), 0)

  return (
    <div style={{
      marginTop: 8, border: '1px solid rgba(34,197,94,.4)', borderRadius: 10,
      background: 'rgba(34,197,94,.06)', padding: g ? 14 : 8,
    }}>
      <div style={{ fontSize: g ? 13.5 : 11, fontWeight: 800, color: '#22c55e', marginBottom: g ? 10 : 6 }}>
        🛒 SACOLA DO CLIENTE ({itens.length} {itens.length === 1 ? 'item' : 'itens'})
      </div>

      {itens.map((i, idx) => (
        <div key={idx} style={{ display: 'flex', alignItems: 'center', gap: g ? 10 : 6, marginBottom: g ? 8 : 4 }}>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontSize: g ? 16 : 12.5, fontWeight: 700, color: 'var(--text)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {i.nome}{!i.produto_id && <span style={{ fontSize: 10, color: '#f59e0b' }}> · fora do cardápio</span>}
            </div>
            {/* O que foi montado dentro do item (quentinha, açaí). Fica à
                vista porque é isso que quem atende confere em voz alta com o
                cliente — e é o que a cozinha vai ler no cupom. */}
            {Array.isArray(i.complementos) && i.complementos.length > 0 && (
              <div style={{ fontSize: g ? 12.5 : 10.5, color: '#22c55e', lineHeight: 1.45 }}>
                {i.complementos.map(c => `${(c.qtd ?? 1) > 1 ? `${c.qtd}× ` : ''}${c.nome}`).join(' · ')}
                {/* Cliente troca de ideia no meio da conversa. Sem este lápis o
                    jeito de mudar o sabor era apagar a linha e montar de novo —
                    e aí perdia a quantidade que já tinha sido combinada. */}
                {onEditar && (
                  <button type="button" onClick={() => onEditar(idx)}
                    title="Trocar o sabor deste item"
                    style={{
                      marginLeft: 6, padding: '1px 7px', borderRadius: 20, cursor: 'pointer',
                      fontSize: g ? 11.5 : 10, fontWeight: 800, verticalAlign: 'middle',
                      border: '1px solid rgba(124,58,237,.6)', background: 'rgba(124,58,237,.15)', color: '#a78bfa',
                    }}>✏️ trocar</button>
                )}
              </div>
            )}
            <div style={{ fontSize: g ? 14 : 11, color: 'var(--text-muted)' }}>
              R$ {Number(i.preco).toFixed(2).replace('.', ',')} · subtotal R$ {(Number(i.preco) * Number(i.qtd)).toFixed(2).replace('.', ',')}
              {/* Por que este preço e não o da vitrine: o atendente confere
                  isso em voz alta com o cliente. */}
              {faixaAplicada(i.faixas_preco, i.qtd)
                ? <span style={{ color: '#22c55e', fontWeight: 700 }}> · atacado {faixaAplicada(i.faixas_preco, i.qtd).qtd_min}+</span>
                : menorFaixa(i.faixas_preco)
                  ? <span style={{ color: '#22c55e', fontWeight: 700 }}> · {menorFaixa(i.faixas_preco).qtd_min}+ sai a R$ {Number(menorFaixa(i.faixas_preco).preco).toFixed(2).replace('.', ',')}</span>
                  : null}
            </div>
            {/* Recado só pra este item ("sem ovo, sem salada"): sai no cupom e
                na cozinha logo abaixo do nome. */}
            {onObs && (
              <input value={i.obs ?? ''} onChange={e => onObs(idx, e.target.value)}
                placeholder="📝 Observação (ex: sem ovo, sem salada)"
                style={{
                  width: '100%', marginTop: 4, padding: g ? '8px 10px' : '5px 8px', fontSize: g ? 14 : 11.5,
                  boxSizing: 'border-box', borderRadius: 7, border: '1px solid var(--border, #2a2a3a)',
                  background: 'var(--bg, transparent)', color: 'var(--text)',
                }} />
            )}
          </div>
          <button type="button" onClick={() => onQtd(idx, -1)} style={btnQtd(g)}>−</button>
          {/* Digitar a quantidade, igual à tela de Vender: no atacado ninguém
              clica 30 vezes no "+" pra vender 30 picolés. */}
          <QtdInput value={i.qtd} onChange={n => onQtdDireta(idx, n)} />
          <button type="button" onClick={() => onQtd(idx, 1)} style={btnQtd(g)}>+</button>
          <button type="button" onClick={() => onRemover(idx)} style={{ ...btnQtd(g), color: '#ef4444' }}>×</button>
        </div>
      ))}

      {itens.length > 0 && (
        <>
          <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: g ? 12 : 8, fontSize: g ? 17.5 : 13, fontWeight: 800, color: 'var(--text)' }}>
            <span>Total dos itens</span>
            <span>R$ {total.toFixed(2).replace('.', ',')}</span>
          </div>
          <button type="button" onClick={onEnviar} disabled={enviando}
            style={{
              width: '100%', marginTop: g ? 12 : 8, padding: g ? '14px 12px' : '9px 10px', borderRadius: 9, border: 'none',
              background: '#22c55e', color: '#fff', fontSize: g ? 16 : 12.5, fontWeight: 800,
              cursor: enviando ? 'default' : 'pointer', opacity: enviando ? .6 : 1,
            }}>
            {enviando ? 'Enviando...' : '📤 Mandar a sacola pro cliente'}
          </button>
          <div style={{ fontSize: g ? 13 : 10.5, color: 'var(--text-muted)', marginTop: 6, lineHeight: 1.5 }}>
            O cliente recebe a lista com os preços. Você continua na conversa
            {roboLigado
              ? <> — pra o robô assumir daqui, use o <strong>Devolver pro robô</strong>.</>
              : '.'}
          </div>
        </>
      )}
    </div>
  )
}
const btnQtd = (g) => ({
  width: g ? 34 : 24, height: g ? 34 : 24, borderRadius: 7, cursor: 'pointer', flexShrink: 0,
  border: '1px solid var(--border, #2a2a3a)', background: 'transparent',
  color: 'var(--text)', fontSize: g ? 17 : 14, fontWeight: 800, lineHeight: 1,
})

// ── Fechar o pedido pela conversa ────────────────────────────────────────────
//
// A sacola já monta os itens. O que faltava era o resto do pedido: endereço,
// forma de pagamento e o botão que joga no sistema. Sem isso o atendente
// conversava aqui e digitava tudo DE NOVO na tela de Vender — dois trabalhos
// pro mesmo pedido, e é na segunda digitação que troca item e valor.
//
// O endereço vem preenchido quando o cliente já pediu antes: é o caso comum, e
// aí o atendente só confere e aperta o botão.
const FORMAS_PGTO = [
  ['dinheiro',    '💵 Dinheiro'],
  ['pix_entrega', '📱 PIX'],
  ['credito',     '💳 Crédito'],
  ['debito',      '💳 Débito'],
  ['cartao',      '💳 Cartão'],
  // Vales (só aparecem em loja que ligou em Minha Loja → Pagamento, mig 0385).
  ['pluxee',      '🍽️ Pluxee'],
  ['alelo',       '🍽️ Alelo'],
  ['vr',          '🍽️ VR'],
  ['ticket',      '🍽️ Ticket'],
]

function FecharPedidoNoChat({ empresa, telefone, nomeThread, itens, onFinalizar, salvando, cadastroVersao = 0, pinChat = null, enderecoRobo = null }) {
  const g = useTelaGrande()
  const [tipo, setTipo] = useState('entrega')
  const [nome, setNome] = useState(nomeThread || '')
  const [cep, setCep] = useState('')
  const [rua, setRua] = useState('')
  const [numero, setNumero] = useState('')
  const [complemento, setComplemento] = useState('')
  const [bairro, setBairro] = useState('')
  const [cidade, setCidade] = useState('')
  const [taxa, setTaxa] = useState('')
  const [pagamento, setPagamento] = useState('dinheiro')
  // Duas formas (mig 0274), igual à Loja Online: o valor da 1ª é digitado e o
  // resto cai na 2ª sozinho.
  const [dividir, setDividir] = useState(false)
  const [forma2, setForma2] = useState('')
  const [valor1, setValor1] = useState('')
  const [troco, setTroco] = useState('')
  const [obs, setObs] = useState('')
  const [msgTaxa, setMsgTaxa] = useState(null)
  const [calculando, setCalculando] = useState(false)
  const [achouCliente, setAchouCliente] = useState(false)
  const [cadastro, setCadastro] = useState(null)   // { id, telefone } do cliente que já existe
  // Pino que o cliente apontou (mandou a localização, ou arrastou no link).
  // Vai junto no pedido: é ele que o app do entregador abre.
  const [pinCadastro, setPinCadastro] = useState(null)  // { lat, lng, ref }
  // Pino que o cliente mandou NESTA conversa, agora. É diferente do de cima:
  // aquele é histórico e só vale se o endereço bater; este é o ponto que ele
  // acabou de apontar, então manda mesmo que quem atende corrija a rua ou o
  // número depois.
  const [pinDoChat, setPinDoChat] = useState(null)      // { lat, lng }
  const pinAplicado = useRef(0)
  const [ruaSug, setRuaSug] = useState([])
  const [ruaSugAberta, setRuaSugAberta] = useState(false)
  // Link do mapa: o cliente é a única pessoa que sabe onde ele mora.
  const [pinBusy, setPinBusy] = useState(false)
  const [pinMsg, setPinMsg] = useState(null)   // { ok, txt }
  const [pinLink, setPinLink] = useState(null)
  const [pinToken, setPinToken] = useState(null)  // amarra o link a ESTE pedido ao fechar

  // Digitou o nome da rua, aparece a lista — mesma busca da tela de Vender e do
  // checkout do cliente. Quem atende está com o cliente falando no ouvido: o
  // CEP ele não sabe, o nome da rua sim.
  useEffect(() => {
    if (tipo !== 'entrega') { setRuaSug([]); return }
    let vivo = true
    const t = setTimeout(async () => {
      try {
        const d = await buscarRuas(empresa?.estado, cidade || empresa?.cidade, rua)
        if (vivo) setRuaSug(d)
      } catch { if (vivo) setRuaSug([]) }
    }, 500)
    return () => { vivo = false; clearTimeout(t) }
  }, [rua, cidade, empresa, tipo])

  // Rua que chegou pela conversa (robô ou escrita no chat): o cadastro não passa por cima.
  const ruaDaConversa = useRef(false)

  // O cadastro do cliente, pelos 8 últimos dígitos (o WhatsApp entrega o mesmo
  // número com e sem o 9). Quem já pediu antes não digita endereço de novo.
  useEffect(() => {
    let vivo = true
    const chave = String(telefone ?? '').replace(/\D/g, '').slice(-8)
    if (!empresa?.id || chave.length < 8) return
    ;(async () => {
      const { data } = await supabase.from('clientes')
        .select('id, telefone, nome, endereco, numero, complemento, bairro, cidade, cep, endereco_lat, endereco_lng, endereco_pin_manual, endereco_pin_ref')
        .eq('empresa_id', empresa.id).ilike('telefone', `%${chave}`)
        .order('created_at', { ascending: false }).limit(1).maybeSingle()
      if (!vivo || !data) return
      // Guarda QUEM é: o cadastro costuma ter o telefone sem o 55 e o WhatsApp
      // manda com. Salvar pelo número do WhatsApp criava um cliente novo em vez
      // de atualizar o que já existe — dois cadastros pra mesma pessoa.
      setCadastro({ id: data.id, telefone: data.telefone })
      setAchouCliente(true)
      if (data.nome) setNome(n => n || data.nome)
      // O endereço que chegou pela conversa (robô ou escrito no chat) é o de
      // HOJE; o do cadastro é o do último pedido. Esta leitura termina depois
      // e passava por cima dele.
      if (ruaDaConversa.current) return
      if (data.endereco) setRua(data.endereco)
      if (data.numero) setNumero(data.numero)
      if (data.complemento) setComplemento(c => c || data.complemento)
      if (data.bairro) setBairro(data.bairro)
      if (data.cidade) setCidade(data.cidade)
      if (data.cep) setCep(data.cep)
      setPinCadastro(data.endereco_pin_manual && data.endereco_lat != null
        ? { lat: Number(data.endereco_lat), lng: Number(data.endereco_lng), ref: data.endereco_pin_ref }
        : null)
    })()
    return () => { vivo = false }
    // `cadastroVersao` sobe quando a localização do chat vira endereço: aí este
    // formulário relê o cadastro e se preenche sozinho, em vez de deixar quem
    // atende digitando de novo um endereço que já está salvo.
  }, [empresa?.id, telefone, cadastroVersao])

  // A localização que o cliente mandou no chat cai DIRETO nos campos daqui.
  // Antes isso abria um popup que só salvava no cadastro — quem atendia via o
  // endereço numa janela e tinha que digitar tudo de novo na lateral pra
  // fechar o pedido. O mapa manda em rua/bairro/cidade/CEP (foi o cliente que
  // apontou o ponto); o número fica com o que já tinha, porque GPS devolve
  // ponto e não número de casa.
  useEffect(() => {
    if (!pinChat?.versao || pinChat.versao === pinAplicado.current) return
    pinAplicado.current = pinChat.versao
    const a = pinChat.endereco ?? {}
    setTipo('entrega')
    if (a.rua) setRua(a.rua)
    if (a.bairro) setBairro(a.bairro)
    if (a.cidade) setCidade(a.cidade)
    if (a.cep) setCep(a.cep.length === 8 ? `${a.cep.slice(0, 5)}-${a.cep.slice(5)}` : a.cep)
    if (a.numero) setNumero(n => n || a.numero)
    setPinDoChat({ lat: pinChat.lat, lng: pinChat.lng })
    setRuaSug([]); setRuaSugAberta(false)
    setMsgTaxa(null)   // endereço novo, taxa velha não vale mais
  }, [pinChat])

  // O que o ROBÔ já coletou na conversa (whatsapp_carrinho) cai aqui ao vivo:
  // entrega/retirada, rua, número, bairro, cidade e o pino. Quem assume depois
  // de o robô travar só confere e finaliza. Só preenche o que veio — campo que
  // o robô não sabe fica como está.
  const roboAplicado = useRef(0)
  useEffect(() => {
    if (!enderecoRobo?.versao || enderecoRobo.versao === roboAplicado.current) return
    roboAplicado.current = enderecoRobo.versao
    if (enderecoRobo.tipo === 'entrega' || enderecoRobo.tipo === 'retirada') setTipo(enderecoRobo.tipo)
    if (enderecoRobo.rua) { ruaDaConversa.current = true; setRua(enderecoRobo.rua) }
    if (enderecoRobo.numero) setNumero(enderecoRobo.numero)
    if (enderecoRobo.bairro) setBairro(enderecoRobo.bairro)
    if (enderecoRobo.cidade) setCidade(enderecoRobo.cidade)
    if (enderecoRobo.cep) {
      const c = String(enderecoRobo.cep).replace(/\D/g, '')
      setCep(c.length === 8 ? `${c.slice(0, 5)}-${c.slice(5)}` : '')
    }
    if (enderecoRobo.lat != null && enderecoRobo.lng != null) {
      setPinDoChat({ lat: Number(enderecoRobo.lat), lng: Number(enderecoRobo.lng) })
    }
    setRuaSug([]); setRuaSugAberta(false)
    setMsgTaxa(null)
  }, [enderecoRobo])

  // CEP preenche rua/bairro/cidade (ViaCEP), igual à tela de Vender.
  async function buscarCep(v) {
    const num = String(v || '').replace(/\D/g, '')
    if (num.length !== 8) return
    try {
      const res = await fetch(`https://viacep.com.br/ws/${num}/json/`)
      const d = await res.json()
      if (d.erro) return
      if (d.logradouro) setRua(d.logradouro)
      if (d.bairro) setBairro(d.bairro)
      if (d.localidade) setCidade(d.localidade)
    } catch { /* CEP fora do ar: segue na mão */ }
  }

  // Manda no WhatsApp do cliente um mapa com o pino já na casa dele: ele arrasta,
  // toca em "É aqui" e o ponto volta pro cadastro sozinho. Sem isso o app do
  // entregador abre o TEXTO do endereço no Google, que larga o pino no meio da rua.
  async function pedirPinNoMapa() {
    if (!rua.trim()) { setPinMsg({ ok: false, txt: 'Escreva a rua antes de pedir o ponto.' }); return }
    setPinBusy(true); setPinMsg(null); setPinLink(null)
    try {
      const sug = pinDoChat ?? pinCadastro
      const tel = String(telefone ?? '').replace(/\D/g, '')
      const { data, error } = await supabase.rpc('criar_pin_link', {
        p_telefone: tel, p_rua: rua.trim(), p_numero: numero.trim() || null,
        p_bairro: bairro.trim() || null, p_cidade: cidade.trim() || null,
        p_estado: null, p_cep: cep.trim() || null,
        p_lat: sug?.lat ?? null, p_lng: sug?.lng ?? null, p_pedido_id: null,
      })
      if (error || !data?.ok) {
        setPinMsg({ ok: false, txt: data?.erro || error?.message || 'Não deu pra gerar o link.' })
        return
      }
      const url = `https://lojaonline.fwcinter.com/local/${data.token}`
      setPinLink(url)
      setPinToken(data.token)
      try { await navigator.clipboard.writeText(url) } catch { /* sem clipboard: o link fica na tela */ }
      if (tel.length >= 10) {
        const texto = `Oi! Pra entrega chegar certinho, confirma no mapa o ponto exato da sua casa:

${url}

É só arrastar o pininho e tocar em "É aqui". 🙂`
        const { data: env } = await supabase.functions.invoke('whatsapp-connect', {
          body: { action: 'send_message', phone: tel, text: texto },
        })
        setPinMsg(env?.ok
          ? { ok: true, txt: '✓ Link enviado no WhatsApp do cliente (e copiado aqui).' }
          : { ok: false, txt: 'Link copiado — no WhatsApp não foi: ' + (env?.erro || 'WhatsApp da loja desconectado.') })
      } else {
        setPinMsg({ ok: false, txt: 'Link copiado. Sem telefone na conversa, mande você mesmo.' })
      }
    } finally {
      setPinBusy(false)
    }
  }

  async function calcularTaxa() {
    if (!rua.trim() && !bairro.trim()) { setMsgTaxa({ ok: false, txt: 'Preencha o bairro (ou a rua) primeiro.' }); return }
    setCalculando(true)
    const r = await taxaDoEndereco(empresa, { rua, numero, bairro, cidade, cep })
    setCalculando(false)
    if (r.taxa == null) { setMsgTaxa({ ok: false, txt: r.texto }); return }   // não mexe na taxa que já estava lá
    setTaxa(String(r.taxa.toFixed(2)))
    setMsgTaxa({ ok: !r.bloqueado, txt: r.bloqueado ? r.texto : `Taxa R$ ${r.taxa.toFixed(2).replace('.', ',')} — ${r.texto}` })
  }

  // Só as formas que a loja aceita. PIX aqui é sempre o PIX direto pra loja
  // (o cliente manda o comprovante): gerar cobrança de gateway é outro caminho,
  // e prometer isso aqui daria um pedido esperando um pagamento que não existe.
  const aceitas = Array.isArray(empresa?.formas_pagamento) ? empresa.formas_pagamento : []
  const formas = FORMAS_PGTO.filter(([id]) => (
    aceitas.length === 0
      ? id === 'dinheiro' || id === 'pix_entrega'
      : id === 'pix_entrega' ? (aceitas.includes('pix_entrega') || aceitas.includes('pix')) : aceitas.includes(id)
  ))
  const formasFinais = formas.length ? formas : FORMAS_PGTO.slice(0, 2)

  const subtotal = itens.reduce((s, i) => s + Number(i.preco) * Number(i.qtd), 0)
  const taxaNum = tipo === 'entrega' ? (parseFloat(String(taxa).replace(',', '.')) || 0) : 0
  // Repasse da maquineta, igual à Loja Online: o cliente que paga no cartão
  // cobre a taxa que a loja configurou em Minha Loja (ex.: CDBom +5% no crédito).
  // Dividido: o acréscimo incide só na parte que passa na maquineta.
  const base = Math.round((subtotal + taxaNum) * 100) / 100
  const dividindo = dividir && !!forma2 && forma2 !== pagamento
  const base1 = dividindo
    ? Math.min(base, Math.max(0, Math.round((parseFloat(String(valor1).replace(',', '.')) || 0) * 100) / 100))
    : base
  const base2 = dividindo ? Math.round((base - base1) * 100) / 100 : 0
  const acrescimo1 = Math.round(base1 * repassePct(empresa, pagamento)) / 100
  const acrescimo2 = dividindo ? Math.round(base2 * repassePct(empresa, forma2)) / 100 : 0
  const acrescimo = Math.round((acrescimo1 + acrescimo2) * 100) / 100
  const total = Math.round((base + acrescimo) * 100) / 100
  const partes = dividindo
    ? [
        { forma: pagamento, valor: Math.round((base1 + acrescimo1) * 100) / 100 },
        { forma: forma2, valor: Math.round((base2 + acrescimo2) * 100) / 100 },
      ]
    : null
  const pctCartao = (dividindo ? [pagamento, forma2] : [pagamento]).map(f => repassePct(empresa, f)).find(p => p > 0) ?? 0
  const valorDinheiro = partes ? (partes.find(p => p.forma === 'dinheiro')?.valor ?? 0) : total
  const temDinheiro = partes ? partes.some(p => p.forma === 'dinheiro') : pagamento === 'dinheiro'
  const divisaoIncompleta = dividindo && (base1 <= 0 || base2 <= 0)
  const faltaEndereco = tipo === 'entrega' && !rua.trim()

  const inp = {
    width: '100%', padding: g ? '10px 12px' : '7px 9px', borderRadius: 8,
    border: '1px solid var(--border, #2a2a3a)', background: 'var(--bg, #0f0f1a)',
    color: 'var(--text)', fontSize: g ? 14.5 : 13, fontFamily: 'inherit',
  }
  const btnEscolha = (ativo) => ({
    flex: 1, minWidth: 84, padding: g ? '9px 10px' : '7px 8px', borderRadius: 9, cursor: 'pointer',
    fontSize: g ? 13.5 : 12, fontWeight: 700, whiteSpace: 'nowrap',
    border: `1px solid ${ativo ? '#22c55e' : 'var(--border, #2a2a3a)'}`,
    background: ativo ? 'rgba(34,197,94,.16)' : 'transparent',
    color: ativo ? '#22c55e' : 'var(--text-muted)',
  })
  const rotulo = { fontSize: 11, fontWeight: 800, letterSpacing: .4, color: 'var(--text-muted)', textTransform: 'uppercase', margin: '0 0 5px' }

  return (
    <div style={{
      marginTop: 8, border: '1px solid var(--border, #2a2a3a)', borderRadius: 10,
      padding: g ? 14 : 10, display: 'flex', flexDirection: 'column', gap: 12,
    }}>
      <div style={{ fontSize: g ? 13.5 : 11, fontWeight: 800, color: 'var(--text-muted)', letterSpacing: .5, textTransform: 'uppercase' }}>
        Fechar o pedido
      </div>

      <div>
        <p style={rotulo}>Entrega ou retirada</p>
        <div style={{ display: 'flex', gap: 6 }}>
          <button type="button" onClick={() => setTipo('entrega')} style={btnEscolha(tipo === 'entrega')}>🛵 Entrega</button>
          <button type="button" onClick={() => setTipo('retirada')} style={btnEscolha(tipo === 'retirada')}>🏪 Retirada</button>
        </div>
      </div>

      <div>
        <p style={rotulo}>Nome do cliente</p>
        <input value={nome} onChange={e => setNome(e.target.value)} placeholder="Como chamar" style={inp} />
        {achouCliente && (
          <div style={{ fontSize: 11.5, color: '#22c55e', marginTop: 4 }}>
            ✓ Cliente já cadastrado — dados vieram do último pedido.
          </div>
        )}
      </div>

      {tipo === 'entrega' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
          <p style={{ ...rotulo, margin: 0 }}>Endereço da entrega</p>
          <div style={{ display: 'flex', gap: 6 }}>
            <input value={cep} onChange={e => { setCep(e.target.value); buscarCep(e.target.value) }}
              placeholder="CEP (preenche sozinho)" inputMode="numeric" style={{ ...inp, flex: 1 }} />
            <input value={numero} onChange={e => setNumero(e.target.value)}
              placeholder="Nº" style={{ ...inp, width: 80, flexShrink: 0 }} />
          </div>
          <input value={complemento} onChange={e => setComplemento(e.target.value)}
            placeholder="Complemento / apartamento (ex.: Apto 302)" style={inp} />
          {/* Digitar o nome da rua e escolher da lista: vem com bairro, cidade
              e CEP juntos, e sem risco de escrever errado o que veio de ouvido. */}
          <div style={{ position: 'relative' }}>
            <input value={rua} autoComplete="off"
              onChange={e => { setRua(e.target.value); setRuaSugAberta(true) }}
              onFocus={() => setRuaSugAberta(true)}
              placeholder="Rua (digite o nome e escolha)" style={inp} />
            {ruaSugAberta && ruaSug.length > 0 && (
              <ListaDeRuas
                sugestoes={ruaSug}
                onFechar={() => setRuaSugAberta(false)}
                onEscolher={r => {
                  const c = String(r.cep ?? '').replace(/\D/g, '')
                  setRua(r.logradouro || rua)
                  if (r.bairro) setBairro(r.bairro)
                  if (r.localidade) setCidade(r.localidade)
                  setCep(c.length === 8 ? `${c.slice(0, 5)}-${c.slice(5)}` : '')
                  setRuaSug([]); setRuaSugAberta(false)
                  // Endereço novo, taxa velha não vale mais.
                  setMsgTaxa(null)
                }}
              />
            )}
          </div>
          <div style={{ display: 'flex', gap: 6 }}>
            <input value={bairro} onChange={e => setBairro(e.target.value)} placeholder="Bairro" style={{ ...inp, flex: 1 }} />
            <input value={cidade} onChange={e => setCidade(e.target.value)} placeholder="Cidade" style={{ ...inp, flex: 1 }} />
          </div>

          <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
            <input value={taxa} onChange={e => setTaxa(e.target.value)} placeholder="Taxa R$"
              inputMode="decimal" style={{ ...inp, width: 110, flexShrink: 0 }} />
            {/* O botão de calcular só aparece com o NÚMERO da casa preenchido:
                sem ele o mapa devolve o meio da rua, e numa rua comprida isso é
                a diferença entre uma faixa de taxa e outra. */}
            {numero.trim() ? (
              <button type="button" onClick={calcularTaxa} disabled={calculando}
                style={{ ...btnEscolha(false), flex: 1, cursor: calculando ? 'wait' : 'pointer' }}>
                {calculando ? 'Calculando…' : '📍 Calcular pelo endereço'}
              </button>
            ) : (
              <span style={{ flex: 1, fontSize: 11.5, lineHeight: 1.4, color: 'var(--text-muted)' }}>
                Ponha o <strong>número da casa</strong> pra calcular a taxa — sem ele o mapa
                erra a distância.
              </span>
            )}
          </div>
          {msgTaxa && (
            <div style={{ fontSize: 11.5, lineHeight: 1.4, color: msgTaxa.ok ? '#22c55e' : '#f59e0b' }}>{msgTaxa.txt}</div>
          )}

          {/* Quem sabe onde mora é o cliente. Este link abre o mapa no celular
              dele com o pino já na casa; ele ajusta e o ponto cai no cadastro. */}
          <button type="button" onClick={pedirPinNoMapa} disabled={pinBusy || !rua.trim()}
            title={rua.trim() ? 'Manda no WhatsApp um mapa pro cliente marcar o ponto exato da casa' : 'Escreva a rua primeiro'}
            style={{ ...btnEscolha(false), width: '100%', cursor: pinBusy ? 'wait' : 'pointer', opacity: rua.trim() ? 1 : 0.5 }}>
            {pinBusy ? 'Gerando o link…' : '🗺️ Cliente marca o ponto no mapa'}
          </button>
          {(pinDoChat || pinCadastro) && !pinLink && (
            <div style={{ fontSize: 11.5, lineHeight: 1.4, color: '#22c55e' }}>
              📍 Já tem o ponto {pinDoChat ? 'que o cliente mandou nesta conversa' : 'guardado no cadastro dele'} — vai junto no pedido.
            </div>
          )}
          {pinMsg && (
            <div style={{ fontSize: 11.5, lineHeight: 1.4, color: pinMsg.ok ? '#22c55e' : '#f59e0b' }}>{pinMsg.txt}</div>
          )}
          {pinLink && (
            <a href={pinLink} target="_blank" rel="noreferrer"
              style={{ fontSize: 11, wordBreak: 'break-all', color: '#a78bfa' }}>{pinLink}</a>
          )}
        </div>
      )}

      <div>
        <p style={rotulo}>Forma de pagamento</p>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          {formasFinais.map(([id, lab]) => (
            <button key={id} type="button" style={btnEscolha(pagamento === id)}
              onClick={() => {
                setPagamento(id)
                if (forma2 === id) setForma2(formasFinais.find(([f]) => f !== id)?.[0] ?? '')
              }}>{lab}</button>
          ))}
        </div>
        {formasFinais.length >= 2 && (
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 8, fontSize: g ? 13.5 : 12, fontWeight: 700, color: 'var(--text)', cursor: 'pointer' }}>
            <input type="checkbox" checked={dividir} style={{ width: 16, height: 16, accentColor: '#7c3aed' }}
              onChange={e => {
                const on = e.target.checked
                setDividir(on)
                if (on) {
                  if (!forma2 || forma2 === pagamento) setForma2(formasFinais.find(([f]) => f !== pagamento)?.[0] ?? '')
                  if (!valor1 && base > 0) setValor1(String(Math.floor(base / 2)))
                }
              }} />
            Pagar em duas formas
          </label>
        )}
        {dividir && formasFinais.length >= 2 && (
          <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <span style={{ fontSize: 12, color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>
                Valor em {formasFinais.find(([f]) => f === pagamento)?.[1] ?? pagamento}: R$
              </span>
              <input value={valor1} onChange={e => setValor1(e.target.value)} inputMode="decimal"
                placeholder="0,00" style={{ ...inp, flex: 1 }} />
            </div>
            <p style={{ ...rotulo, margin: '4px 0 0' }}>O resto em</p>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              {formasFinais.filter(([f]) => f !== pagamento).map(([id, lab]) => (
                <button key={id} type="button" onClick={() => setForma2(id)} style={btnEscolha(forma2 === id)}>{lab}</button>
              ))}
            </div>
            {dividindo && (
              <div style={{ fontSize: 12, lineHeight: 1.4, color: divisaoIncompleta ? '#f59e0b' : 'var(--text-muted)' }}>
                {divisaoIncompleta
                  ? 'Ponha um valor menor que o total na 1ª forma.'
                  : partes.map(p => `${formasFinais.find(([f]) => f === p.forma)?.[1] ?? p.forma} R$ ${p.valor.toFixed(2).replace('.', ',')}`).join('  +  ')}
              </div>
            )}
          </div>
        )}
        {temDinheiro && (
          <input value={troco} onChange={e => setTroco(e.target.value)} inputMode="decimal"
            placeholder={`Troco para R$ (${partes ? 'no dinheiro' : 'total'} ${valorDinheiro.toFixed(2).replace('.', ',')})`}
            style={{ ...inp, marginTop: 6 }} />
        )}
        {acrescimo > 0 && (
          <div style={{ fontSize: 11.5, lineHeight: 1.4, color: '#f59e0b', marginTop: 6 }}>
            {dividindo ? 'Na parte do cartão' : 'Nesta forma'} a loja cobra +{String(pctCartao).replace('.', ',')}% (R$ {acrescimo.toFixed(2).replace('.', ',')}) — taxa da maquineta, já está no total.
          </div>
        )}
      </div>

      <div>
        <p style={rotulo}>Observação (opcional)</p>
        <input value={obs} onChange={e => setObs(e.target.value)}
          placeholder="Ex.: portão azul, sem cebola" style={inp} />
      </div>

      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', fontSize: g ? 17 : 14, fontWeight: 800, color: 'var(--text)' }}>
        <span>Total do pedido</span>
        <span>R$ {total.toFixed(2).replace('.', ',')}</span>
      </div>
      {(tipo === 'entrega' || acrescimo > 0) && (
        <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: -8 }}>
          itens R$ {subtotal.toFixed(2).replace('.', ',')}
          {tipo === 'entrega' && ` + taxa R$ ${taxaNum.toFixed(2).replace('.', ',')}`}
          {acrescimo > 0 && ` + cartão R$ ${acrescimo.toFixed(2).replace('.', ',')}`}
        </div>
      )}

      <button type="button" disabled={salvando || faltaEndereco || !itens.length || divisaoIncompleta}
        onClick={() => onFinalizar({
          tipo, nome, cep, rua, numero, complemento, bairro, cidade, taxa: taxaNum,
          pagamento, partes, troco: temDinheiro ? troco : '', obs, subtotal, acrescimo, total, cadastro, pinToken,
          // O pino da conversa vem na frente: é o ponto que o cliente apontou
          // agora, e vale mesmo que quem atende tenha corrigido a rua depois.
          // O do cadastro só vale se for DESTE endereço: o cliente que mudou de
          // casa tem pino velho guardado, e ele levaria o motoboy pro lugar
          // errado com o endereço certo escrito no papel.
          pino: pinDoChat ?? (pinCadastro && chaveEnderecoJS({ rua, numero, cidade }) === pinCadastro.ref
            ? { lat: pinCadastro.lat, lng: pinCadastro.lng }
            : null),
          pinoDoChat: !!pinDoChat,
        })}
        style={{
          width: '100%', padding: g ? '14px 12px' : '10px', borderRadius: 9, border: 'none',
          background: (salvando || faltaEndereco || !itens.length || divisaoIncompleta) ? 'var(--border, #2a2a3a)' : '#7c3aed',
          color: '#fff', fontSize: g ? 16 : 13, fontWeight: 800,
          cursor: (salvando || faltaEndereco || !itens.length || divisaoIncompleta) ? 'default' : 'pointer',
        }}>
        {salvando ? 'Lançando...' : faltaEndereco ? 'Falta o endereço da entrega' : divisaoIncompleta ? 'Confira a divisão do pagamento' : '✅ Finalizar e jogar no sistema'}
      </button>
      <div style={{ fontSize: g ? 12.5 : 10.5, color: 'var(--text-muted)', lineHeight: 1.5, marginTop: -6 }}>
        O pedido entra já confirmado, igual ao da tela de Vender — imprime, vai pro
        entregador e conta no caixa. O cliente recebe o número do pedido no WhatsApp.
      </div>
    </div>
  )
}

// Tempo previsto (min) pra ficar pronto — usa o tempo do Raio de Entrega por KM,
// sem perguntar ao lojista. Ordem: distância→faixa; senão faixa pela taxa; senão
// maior tempo das faixas; senão tempo_entrega_max. (haversineKm já existe acima.)
function tempoPrevistoMin(pedido, empresa) {
  const faixas = Array.isArray(empresa?.taxas_entrega_km) ? empresa.taxas_entrega_km : []
  if (pedido.tipo_entrega !== 'retirada' && faixas.length) {
    const ord = [...faixas].sort((a, b) => Number(a.km) - Number(b.km))
    if (empresa?.latitude && empresa?.longitude && pedido.endereco_lat && pedido.endereco_lng) {
      const km = haversineKm(Number(empresa.latitude), Number(empresa.longitude), Number(pedido.endereco_lat), Number(pedido.endereco_lng))
      const f = ord.find(x => km <= Number(x.km)) || ord[ord.length - 1]
      if (Number(f?.tempo) > 0) return Number(f.tempo)
    }
    const porTaxa = ord.find(x => Number(x.taxa) === Number(pedido.taxa_entrega))
    if (Number(porTaxa?.tempo) > 0) return Number(porTaxa.tempo)
    const maxT = Math.max(...ord.map(x => Number(x.tempo) || 0))
    if (maxT > 0) return maxT
  }
  return Number(empresa?.tempo_entrega_max) || 40
}

// Mensagens soltas viram conversas (uma por canal + cliente). Fica fora do
// componente porque a caixa monta duas listas com a mesma regra: a do dia e a
// que a busca por número traz do banco.
function montarThreads(msgs) {
  return Object.values(msgs.reduce((acc, m) => {
    const k = `${m.canal}|${m.cliente_ref}`
    if (!acc[k]) acc[k] = { key: k, canal: m.canal, cliente_ref: m.cliente_ref, cliente_nome: m.cliente_nome, msgs: [], unread: 0 }
    acc[k].msgs.push(m)
    if (m.cliente_nome) acc[k].cliente_nome = m.cliente_nome
    if (m.remetente === 'cliente' && !m.lida) acc[k].unread++
    return acc
  }, {}))
}

// Conversa mexida por último no topo.
function ordenarThreads(threads) {
  return [...threads].sort((a, b) =>
    new Date(b.msgs[b.msgs.length - 1].created_at) - new Date(a.msgs[a.msgs.length - 1].created_at)
  )
}

// ── Componente principal ────────────────────────────────────
// Acerto do entregador: fecha as corridas do dia e, se o dinheiro saiu da
// gaveta, lança a sangria junto.
//
// A pergunta que importa NÃO é "desconta do dinheiro dele?" — é o que saiu do
// caixa. O total do pedido já entrou no caixa na confirmação (mig 0334), então
// o dinheiro que ficou na mão dele saiu da gaveta mesmo sem nunca ter chegado.
// Por isso a conta tem duas pernas: o que ele reteve + o que você completou,
// e só a parte paga pelo caixa vira sangria.
function ModalAcertoEntregador({ dados, onFechar, onConfirmar }) {
  const [ficou, setFicou] = useState(true)
  const [ondePagou, setOndePagou] = useState('caixa')
  const [salvando, setSalvando] = useState(false)
  // Caixas abertos da loja. Quase sempre é um só — aí nem pergunto. Mas tem
  // loja rodando com quatro abertos ao mesmo tempo (Lá em Casa, 18/10), e aí
  // escolher sozinho pelo mais recente jogaria a sangria no caixa errado.
  const [caixas, setCaixas] = useState([])
  const [caixaId, setCaixaId] = useState(null)
  useEffect(() => {
    if (!dados) { setCaixas([]); setCaixaId(null); return }
    let vivo = true
    supabase.from('caixas')
      .select('id, aberto_em, aberto_por')
      .eq('status', 'aberto')
      .order('aberto_em', { ascending: false })
      .then(({ data }) => {
        if (!vivo) return
        setCaixas(data ?? [])
        setCaixaId(data?.[0]?.id ?? null)
      })
    return () => { vivo = false }
  }, [dados])
  if (!dados) return null

  const { nome, ids, aReceber, emDinheiro, encosto = 0, entregadorId = null } = dados
  const brl = v => `R$ ${Number(v || 0).toFixed(2).replace('.', ',')}`
  const retido = ficou ? Math.min(emDinheiro, aReceber) : 0
  const restante = aReceber - retido
  const sangria = retido + (ondePagou === 'caixa' ? restante : 0)
  const sobra = ficou ? emDinheiro - retido : 0   // ele reteve mais do que devia receber

  const caixaLinha = { display: 'flex', alignItems: 'flex-start', gap: 9, cursor: 'pointer', fontSize: 14, lineHeight: 1.4 }

  return (
    <div onClick={onFechar}
      style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,.55)', zIndex: 4000, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 14 }}>
      <div onClick={e => e.stopPropagation()}
        style={{ width: '100%', maxWidth: 440, background: 'var(--surface, #16161f)', border: '1px solid var(--border, #2a2a3a)', borderRadius: 14, padding: 18, display: 'flex', flexDirection: 'column', gap: 13, maxHeight: '92vh', overflowY: 'auto' }}>
        <div style={{ fontSize: 18, fontWeight: 800, color: 'var(--text)' }}>Acertar com {nome}</div>
        <div style={{ fontSize: 14, color: 'var(--text-muted)', lineHeight: 1.45 }}>
          Taxa das {ids.length} corridas: <strong style={{ color: '#16a34a' }}>{brl(aReceber - encosto)}</strong><br />
          {encosto > 0 && <>Encosto do dia: <strong style={{ color: '#16a34a' }}>{brl(encosto)}</strong><br /></>}
          {encosto > 0 && <>Total a pagar a ele: <strong style={{ color: '#16a34a' }}>{brl(aReceber)}</strong><br /></>}
          Dinheiro das entregas que ele recebeu: <strong style={{ color: '#0ea5e9' }}>{brl(emDinheiro)}</strong>
        </div>

        <label style={caixaLinha}>
          <input type="checkbox" checked={ficou} onChange={e => setFicou(e.target.checked)} style={{ width: 19, height: 19, marginTop: 1, flexShrink: 0 }} />
          <span style={{ color: 'var(--text)' }}>Ele ficou com o dinheiro das entregas ({brl(emDinheiro)})</span>
        </label>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
          <div style={{ fontSize: 13.5, fontWeight: 700, color: 'var(--text)' }}>
            {retido > 0 ? `Os ${brl(restante)} que faltam, você pagou:` : 'Os ' + brl(aReceber) + ' você pagou:'}
          </div>
          {[['caixa', '💵 Do caixa (saiu da gaveta)'], ['fora', '📲 Por PIX / fora do caixa']].map(([v, rot]) => (
            <label key={v} style={caixaLinha}>
              <input type="radio" name="ondePagou" checked={ondePagou === v} onChange={() => setOndePagou(v)} style={{ width: 19, height: 19, marginTop: 1, flexShrink: 0 }} />
              <span style={{ color: 'var(--text)' }}>{rot}</span>
            </label>
          ))}
          {/* Só pergunta QUAL caixa quando há mais de um aberto. Com um só, a
              escolha seria uma pergunta sem resposta possível. */}
          {sangria > 0.004 && caixas.length > 1 && (
            <label style={{ display: 'flex', flexDirection: 'column', gap: 5, marginTop: 4 }}>
              <span style={{ fontSize: 13, fontWeight: 700, color: '#f59e0b' }}>Há {caixas.length} caixas abertos — tirar de qual?</span>
              <select value={caixaId ?? ''} onChange={e => setCaixaId(e.target.value)}
                style={{ padding: '10px 12px', borderRadius: 9, border: '1px solid var(--border, #2a2a3a)', background: 'var(--input-bg, var(--bg))', color: 'var(--text)', fontSize: 14 }}>
                {caixas.map((c, i) => (
                  <option key={c.id} value={c.id}>
                    {i === 0 ? 'Mais recente · ' : ''}aberto {new Date(c.aberto_em).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>

        {sobra > 0.004 && (
          <div style={{ fontSize: 12.5, lineHeight: 1.45, color: '#eab308', background: 'rgba(234,179,8,.12)', border: '1px solid rgba(234,179,8,.4)', borderRadius: 8, padding: '9px 11px' }}>
            Ele recebeu {brl(emDinheiro)} e a taxa dele é só {brl(aReceber)}. Então ele ainda devolve <strong>{brl(sobra)}</strong> — e isso já está contado na sangria abaixo.
          </div>
        )}

        <div style={{ borderTop: '1px solid var(--border, #2a2a3a)', paddingTop: 11, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <span style={{ fontSize: 14, fontWeight: 700, color: 'var(--text)' }}>Sangria que vou lançar</span>
          <strong style={{ fontSize: 20, color: sangria > 0 ? '#f59e0b' : 'var(--text-muted)' }}>{brl(sangria)}</strong>
        </div>
        {sangria <= 0 && (
          <div style={{ fontSize: 12.5, color: 'var(--text-muted)', lineHeight: 1.4, marginTop: -6 }}>
            Nada saiu da gaveta — só vou marcar as corridas como pagas.
          </div>
        )}

        <div style={{ fontSize: 12.5, lineHeight: 1.45, color: '#f87171', background: 'rgba(248,113,113,.1)', border: '1px solid rgba(248,113,113,.4)', borderRadius: 8, padding: '9px 11px' }}>
          ⚠️ Isso <strong>não tem como desfazer</strong>. As {ids.length} corridas{encosto > 0 ? ' e o encosto' : ''} ficam pagas de vez.
        </div>

        <div style={{ display: 'flex', gap: 9 }}>
          <button type="button" onClick={onFechar} disabled={salvando}
            style={{ flex: 1, padding: '12px', borderRadius: 10, border: '1px solid var(--border, #2a2a3a)', background: 'transparent', color: 'var(--text-muted)', fontWeight: 700, fontSize: 14.5, cursor: 'pointer' }}>
            Cancelar
          </button>
          <button type="button" disabled={salvando}
            onClick={async () => { setSalvando(true); await onConfirmar({ ids, sangria, nome, caixaId, encosto, entregadorId }); setSalvando(false) }}
            style={{ flex: 1.4, padding: '12px', borderRadius: 10, border: 'none', background: '#16a34a', color: '#fff', fontWeight: 800, fontSize: 14.5, cursor: salvando ? 'wait' : 'pointer' }}>
            {salvando ? 'Salvando…' : 'Confirmar acerto'}
          </button>
        </div>
      </div>
    </div>
  )
}

export default function PainelPedidos() {
  const { empresa, logout, profile, voltarSuperAdmin } = useAuth()
  // Super admin que entrou numa loja pelo gestor: pode voltar à lista de lojas.
  const temBackupSuperAdmin = !!localStorage.getItem('crm_superadmin_backup')
  // Só o dono (admin/super_admin) pode editar o preço de item da mesa.
  // Só serve pros dois botões da mesa: corrigir o preço de um item (açaí no peso)
  // e ajustar a taxa de serviço. Os dois são VENDA, não financeiro — e quem está
  // com o caixa na mão precisa deles pra fechar a conta certa. Por isso o
  // vendedor entrou aqui em 13/10/2026, junto com a conta azul.
  const podeFinanceiro = ['admin', 'super_admin', 'vendedor'].includes(profile?.perfil)
  // Voltou do Portal pro gestor: desliga a marca, senão o dono fica solto no domínio do gestor.
  useEffect(() => { marcarPortalNoGestor(false) }, [])
  const { theme, toggleTheme } = useTheme()
  const [pedidos, setPedidos] = useState([])
  const [entregadores, setEntregadores] = useState([])
  const [carregando, setCarregando] = useState(true)
  const [lojaAberta, setLojaAberta] = useState(false)
  const [excecoesLoja, setExcecoesLoja] = useState({}) // feriados/folgas (mig 0142)
  const [togglingLoja, setTogglingLoja] = useState(false)
  const [avisoHorario, setAvisoHorario] = useState(null)
  const [pedidoRecusando, setPedidoRecusando] = useState(null)
  const [pedidoAceitando, setPedidoAceitando] = useState(null) // pedido no modal de aceite (tempo de preparo)
  const [pedidoMensagem, setPedidoMensagem] = useState(null)
  const [vendaAberta, setVendaAberta] = useState(false)
  const [vendaEditando, setVendaEditando] = useState(null) // pedido de balcão sendo editado

  // Se o vendedor tinha uma venda de balcão pela metade e saiu da tela, reabre
  // o modal ao voltar (o rascunho fica salvo no localStorage — ver ModalVenda).
  useEffect(() => {
    const d = lerDraftVenda(empresa?.id)
    if (d && d.cart && Object.keys(d.cart).length > 0) setVendaAberta(true)
  }, [empresa?.id])
  const [comandas, setComandas] = useState([]) // mesas (autoatendimento QR) abertas
  const [comandaFechando, setComandaFechando] = useState(null) // comanda no modal de fechar conta
  // Controle da releitura das comandas (ver carregarComandas): qual leitura é a
  // mais nova e quando foi o último fechamento feito aqui.
  const comandasSeqRef = useRef(0)
  const comandaEscritaRef = useRef(0)
  const mesaPrintRef = useRef({}) // buffer p/ imprimir itens da mesa juntos
  const contaMesaImpressaRef = useRef(null) // ids de comanda cuja CONTA já saiu (garçom fechou)
  const [pedidoDetalhe, setPedidoDetalhe] = useState(null) // pedido aberto em detalhe (card completo)
  const [modalCodRetirada, setModalCodRetirada] = useState(null) // retirada aguardando o código do cliente
  const [taxaEditando, setTaxaEditando] = useState(null) // corrida cuja taxa do motoboy o dono está editando
  const [autoImprimir, setAutoImprimir] = useState(autoImprimirAtivo)
  const [aceitarAuto, setAceitarAuto] = useState(aceitarAutoAtivo)
  // NFC-e: a loja habilitou a emissão E registrou o certificado no emissor?
  const [nfceHabilitada, setNfceHabilitada] = useState(false)
  const [trocaPag, setTrocaPag] = useState(null)   // pedido com a forma de pagamento sendo corrigida
  const [descontoPed, setDescontoPed] = useState(null) // pedido que está recebendo desconto
  const [nfceEmitindo, setNfceEmitindo] = useState(null) // id do pedido em emissão
  useEffect(() => {
    if (!empresa?.id) return
    supabase.from('empresa_fiscal').select('ativo, focus_registrada').eq('empresa_id', empresa.id).maybeSingle()
      .then(({ data }) => setNfceHabilitada(!!(data?.ativo && data?.focus_registrada)))
  }, [empresa?.id])

  // Corrige o que o cliente REALMENTE pagou. Mexe so no pagamento: a conta do
  // caixa (mig 0334) le este campo, entao e isto que faz o dia fechar.
  async function salvarTrocaPagamento(pedido, forma, trocoPara, partes = null) {
    // Fiado so vira por aqui no pedido de balcao COM cliente, e a divida entra
    // junto (mesma regra do + Vender): sem a linha em `vendas` ninguem cobra.
    if (forma === 'fiado') {
      const { data: ped } = await supabase.from('pedidos_delivery')
        .select('cliente_id, numero_pedido, total').eq('id', pedido.id).single()
      if (!ped?.cliente_id) { alert('Fiado precisa de cliente cadastrado neste pedido.'); return }
      const { data: ja } = await supabase.from('vendas').select('id').eq('pedido_id', pedido.id).limit(1)
      if (!ja?.length) {
        const { error: eV } = await supabase.from('vendas').insert({
          empresa_id: empresa.id, cliente_id: ped.cliente_id, forma_pagamento: 'fiado', status: 'entregue',
          total: ped.total, pedido_id: pedido.id, observacoes: 'Balcao - Pedido #' + (ped.numero_pedido ?? ''),
        })
        if (eV) { alert('Não consegui registrar a dívida: ' + eV.message); return }
      }
    }
    // SAINDO DO FIADO, A DÍVIDA TEM QUE SAIR JUNTO (26/10/2026).
    //
    // O caminho de ida já estava certo: dinheiro → fiado cria a linha em
    // `vendas` e o cliente aparece devendo. A VOLTA não existia. O caso é o
    // mais comum de todos: ele levou fiado, voltou e pagou, a loja corrige pra
    // dinheiro — e o nome dele continuava na lista de quem deve, para sempre.
    // Mesma coisa quando o fiado foi marcado por engano.
    //
    // Usa a mesma função do botão "apagar fiado" da tela de Fiado: ela registra
    // o porquê e RECUSA quando a dívida já teve recebimento — e aí a troca
    // inteira para, porque um pedido pago em dinheiro com dívida viva é pior
    // que não ter corrigido nada.
    if (pedido.forma_pagamento === 'fiado' && forma !== 'fiado') {
      const { data: divida } = await supabase.from('vendas')
        .select('id').eq('pedido_id', pedido.id).neq('status', 'cancelado').limit(1).maybeSingle()
      if (divida?.id) {
        const { error: eC } = await supabase.rpc('cancelar_venda_fiado', {
          p_venda_id: divida.id,
          p_motivo: `pagamento corrigido para ${nomeForma(forma)} no gestor`,
        })
        if (eC) {
          alert('A dívida deste pedido não pôde ser apagada:\n\n' + eC.message
            + '\n\nO pagamento NÃO foi alterado. Acerte o recebimento na tela de Fiado e tente de novo.')
          return
        }
      }
    }
    // Com `partes` (2 formas) o gatilho do banco valida a soma e marca 'dividido'.
    const { error } = await supabase.from('pedidos_delivery').update(partes ? {
      forma_pagamento: 'dividido',
      pagamentos: partes,
    } : {
      forma_pagamento: forma,
      // Pagamento dividido deixa de existir quando se escolhe uma forma unica —
      // senao o caixa somaria as partes antigas E a nova.
      pagamentos: null,
      troco_para: forma === 'dinheiro' ? trocoPara : null,
    }).eq('id', pedido.id)
    if (error) { alert('N\u00e3o consegui salvar: ' + error.message); return }
    setTrocaPag(null)
  }

  // Desconto no pedido: muda `desconto` e `total` (o que o cliente paga). A taxa
  // de entrega fica como está, então o ganho do motoboy não muda. No dividido, o
  // gatilho validar_pagamentos_pedido ajusta a parte em dinheiro sozinho.
  async function salvarDesconto(pedido, desconto, novoTotal) {
    if (pedido.forma_pagamento === 'fiado') {
      alert('Pedido no fiado: a dívida já foi lançada com o valor antigo. Troque a forma de pagamento antes de dar o desconto.')
      return
    }
    const { error } = await supabase.from('pedidos_delivery')
      .update({ desconto, total: novoTotal }).eq('id', pedido.id)
    if (error) { alert('Não consegui salvar o desconto: ' + error.message); return }
    setDescontoPed(null)
  }

  async function handleEmitirNfce(pedido) {
    if (!pedido?.id) return
    setNfceEmitindo(pedido.id)
    try {
      const { data: { session } } = await supabase.auth.getSession()
      const base = import.meta.env.VITE_SUPABASE_URL ?? 'https://ycytrsqdvrviihkqfvno.supabase.co'
      const r = await fetch(`${base}/functions/v1/emitir-nfce`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session?.access_token}` },
        body: JSON.stringify({ acao: 'emitir', pedido_id: pedido.id }),
      })
      const resp = await r.json()
      if (resp?.ok || resp?.ja_emitida) {
        const danfe = resp?.nota?.danfe_url
        if (danfe) window.open(danfe, '_blank')
        alert(resp?.ja_emitida ? 'NFC-e já emitida para este pedido.' : 'NFC-e autorizada! Abrindo o cupom (DANFE).')
      } else if (resp?.status === 'processando') {
        alert('NFC-e enviada, aguardando autorização da SEFAZ. Consulte em instantes.')
      } else {
        alert(`Não foi possível emitir a NFC-e:\n${resp?.mensagem || resp?.error || 'erro desconhecido'}`)
      }
    } catch (e) {
      alert(`Erro ao emitir NFC-e: ${e}`)
    } finally {
      setNfceEmitindo(null)
    }
  }
  // App Impressora FWC conectado + com impressora? Se sim, ele imprime os
  // pedidos (delivery/balcão) sozinho — o navegador NÃO imprime junto (evita 2x).
  const [fwcAppImprime, setFwcAppImprime] = useState(false)
  const [fwcPausado, setFwcPausado] = useState(false)
  const [fwcVersao, setFwcVersao] = useState(0)        // versão do app (>=11 tem filtro por origem)
  const [fwcFiltros, setFwcFiltros] = useState(null)   // o que ESTE PC imprime (null = tudo)
  const fwcImprimeRef = useRef(false)
  const fwcEmpurrouEm = useRef(0)
  // O ping roda de um efeito que nasce uma vez: ele le a loja/perfil de AGORA por aqui.
  const fwcCtx = useRef({})
  fwcCtx.current = { empresaId: empresa?.id ?? null, perfil: profile?.perfil ?? null }
  useEffect(() => {
    let vivo = true
    const ping = async () => {
      let on = false, pausado = false, versao = 0, filtros = null
      try {
        const r = await fwcFetch('/api/status', { timeout: 3000, cache: 'no-store' })
        const j = await r.json().catch(() => null)
        on = !!(j && j.logado && j.impressora)
        pausado = !!(j && j.pausado)
        versao = Number(j?.versao || 0)
        filtros = j?.filtros ?? null
        // SESSAO DO APP, RENOVADA POR AQUI.
        //
        // O app entra na conta com a sessao EMPRESTADA deste navegador (mesmo
        // refresh token). Cada um renova o seu pedaco por conta propria, e o
        // Supabase invalida a copia que ficou velha: cerca de 1 h depois, o app
        // perdia a sessao calado. Ele seguia "conectado" no painel mas parava de
        // ler a cozinha e de reportar saude, enquanto a conta e a pre-conta
        // (empurradas pelo gestor) continuavam saindo. Foi o que parou o Mickey
        // as 20:06 de 22/10/2026, e o Braseiro em 12/10.
        //
        // Aqui o gestor entrega a sessao FRESCA a cada 20 min (e na hora, se o app
        // estiver sem login). So na loja certa: quem navega em outra loja
        // (super admin) nao pode trocar a conta do app do PC.
        const lojaDoApp = j?.empresaId || null
        const minha = fwcCtx.current.empresaId
        const ehMinhaLoja = !!minha && fwcCtx.current.perfil !== 'super_admin'
          && (lojaDoApp ? lojaDoApp === minha : !j?.logado)
        const velha = Date.now() - fwcEmpurrouEm.current > 20 * 60 * 1000
        if (j && ehMinhaLoja && (velha || !j.logado)) {
          const { data: sdata } = await supabase.auth.getSession()
          const s = sdata?.session
          if (s?.access_token && s?.refresh_token) {
            fwcEmpurrouEm.current = Date.now()
            fwcFetch('/api/adotar-sessao', {
              timeout: 8000, method: 'POST', headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ access_token: s.access_token, refresh_token: s.refresh_token, empresa_id: minha }),
            }).catch(() => { fwcEmpurrouEm.current = 0 })
          }
        }
      } catch (e) { on = false }
      if (vivo) { setFwcAppImprime(on); fwcImprimeRef.current = on; setFwcPausado(pausado); setFwcVersao(versao); setFwcFiltros(filtros) }
    }
    ping(); const id = setInterval(ping, 15000)
    return () => { vivo = false; clearInterval(id) }
  }, [])
  // Liga/desliga o que ESTA impressora imprime (por origem). Salva no app FWC deste PC.
  const FWC_ORIGENS = [
    { k: 'mesa', lbl: 'Mesa (comandas)' },
    { k: 'whatsapp', lbl: 'WhatsApp' },
    { k: 'ifood', lbl: 'iFood' },
    { k: 'balcao', lbl: 'Balcão' },
    { k: 'cardapio', lbl: 'Cardápio (loja online)' },
    { k: 'app', lbl: 'App' },
  ]
  async function toggleFwcFiltro(key) {
    const base = {}
    for (const { k } of FWC_ORIGENS) base[k] = (fwcFiltros?.[k] !== false)
    base[key] = !base[key]
    setFwcFiltros(base) // otimista
    try {
      await fwcFetch('/api/filtros', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ filtros: base }),
      })
    } catch { setFwcFiltros(fwcFiltros) /* reverte */ }
  }
  // Atalho do topo: liga/pausa a impressão automática do app FWC.
  async function toggleFwcPausa() {
    const novo = !fwcPausado
    setFwcPausado(novo) // otimista
    try {
      await fwcFetch('/api/pausar', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ pausado: novo }),
      })
    } catch { setFwcPausado(!novo) /* reverte se falhou */ }
  }

  // Este aparelho TEM uma térmica pareada e conectada? Então ele é a estação de
  // impressão da loja — o garçom lança do celular dele, e quem cospe o papel é
  // este aqui. Parear impressora é ato explícito: ninguém pareia pra não
  // imprimir. Por isso a térmica conectada vale por si, sem depender do
  // interruptor "Auto-imprimir" (que nasceu pro caminho do navegador, onde a
  // impressão abre janela e atrapalha).
  const ehEstacaoDeImpressao = () => window.__fwcBtConectada === true
  const deveAutoImprimir = () => autoImprimirAtivo() || ehEstacaoDeImpressao()

  // ── Pedido agendado (mig 0222) ───────────────────────────────
  // Ele entra no painel na hora que o cliente faz — mas guardado: não toca e
  // não imprime, senão a cozinha recebe às 8h da manhã o almoço das 11h.
  // Faltando `agendamento_libera_min` pra hora combinada, vira pedido normal e
  // aí sim toca, imprime e (se estiver ligado) é aceito sozinho.
  const liberaAgendaMin = Number(empresa?.agendamento_libera_min ?? 45)
  const [ticAgenda, setTicAgenda] = useState(0)
  const agendadosPendentesRef = useRef(new Set())
  const ehAgendadoPendente = (p) => !!p?.agendado_para
    && !STATUS_FINALIZADOS.has(p.status)
    && aguardandoHora(horaDeLiberar(p), liberaAgendaMin)

  // Relógio só enquanto existe agendado na tela.
  useEffect(() => {
    if (!pedidos.some(p => p.agendado_para)) return
    const id = setInterval(() => setTicAgenda(t => t + 1), 30000)
    return () => clearInterval(id)
  }, [pedidos])

  useEffect(() => {
    const pendentes = agendadosPendentesRef.current
    for (const p of pedidos) {
      if (!p.agendado_para) continue
      if (ehAgendadoPendente(p)) { pendentes.add(p.id); continue }
      // Só solta o que ESTAVA guardado nesta tela. Sem esse `has`, abrir o
      // painel no meio da tarde imprimiria de novo todo agendado do dia.
      if (!pendentes.has(p.id)) continue
      pendentes.delete(p.id)
      // O agendado já entra ACEITO (mig 0224), então aqui ele costuma estar em
      // 'confirmado' — e é assim mesmo que precisa imprimir. Só quem ainda está
      // 'aguardando' passa pelo aceite (manual ou automático).
      if (!['aguardando', 'confirmado'].includes(p.status)) continue
      if (deveAutoImprimir() && !fwcImprimeRef.current) autoImprimirPedido(p)
      iniciarLoopSom()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pedidos, ticAgenda])

  // ── ACEITE AUTOMÁTICO: um lugar só, olhando a LISTA ──
  // Morava dentro do aviso em tempo real. Pedido que entrava pela recarga (30s,
  // volta pra aba, reconexão) ou que já esperava quando a tela abriu tocava e
  // ficava parado até o relógio cancelar e estornar o PIX (Zebu, 30/11/2026).
  // Venha de onde vier, ele passa por aqui. Prazo vencido não é aceito: o
  // relógio do cartão cuida dele.
  const aceiteTentadoRef = useRef(new Set())
  useEffect(() => {
    const tentados = aceiteTentadoRef.current
    for (const p of pedidos) {
      // Já saiu de 'aguardando': se alguém voltar o passo, não aceita de novo.
      if (p.status !== 'aguardando') { tentados.add(p.id); continue }
      if (!aceitarAutoAtivo() || tentados.has(p.id) || ehAgendadoPendente(p)) continue
      const atraso = Date.now() - new Date(inicioDoAceite(p)).getTime()
      if (pagoOnline(p) ? atraso > ACEITE_AUTO_PAGO_MS : getTempoRestante(inicioDoAceite(p), null) === 0) continue
      tentados.add(p.id)
      handleConfirmar(p.id, tempoPrevistoMin(p, empresa), p)
        .then(ok => { if (ok === false) tentados.delete(p.id) })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pedidos, ticAgenda, aceitarAuto])

  function patchConfigLocal(patch) {
    try {
      const cfg = JSON.parse(localStorage.getItem('painelConfig') || '{}')
      Object.assign(cfg, patch)
      localStorage.setItem('painelConfig', JSON.stringify(cfg))
    } catch {
      localStorage.setItem('painelConfig', JSON.stringify(patch))
    }
  }
  function toggleAutoImprimir() {
    const novo = !autoImprimir
    setAutoImprimir(novo)
    patchConfigLocal({ autoImprimir: novo })
  }
  function toggleAceitarAuto() {
    const novo = !aceitarAuto
    setAceitarAuto(novo)
    patchConfigLocal({ aceitarAuto: novo })
  }

  async function handleImprimir(pedido) {
    // Sem o app FWC, a única saída é o navegador — mas aí o lojista
    // precisa SABER, senão ele aperta reimprimir, aparece a janela do Chrome
    // perguntando a impressora e ele conclui que o sistema está quebrado.
    const via = await imprimirCupom(pedido, empresa)
    if (via === 'navegador') {
      alert([
        'Não achei o app Impressora FWC neste computador.',
        '',
        'Abri a impressão pelo navegador. Se a térmica é a da loja, confira se o app',
        'Impressora FWC está aberto E LOGADO — sem login ele também não imprime sozinho.',
      ].join('\n'))
    }
  }

  // Impressão pela térmica Bluetooth do CELULAR (Web Bluetooth) — caminho
  // separado e isolado do sistema FWC. Carregado sob demanda (só quem usa).
  async function handleImprimirCelular(pedido) {
    try {
      const mod = await import('../utils/imprimirBluetooth')
      // Aparelho SEM térmica (iPhone da dona, celular do garçom): em vez de abrir a
      // lista de Bluetooth, pede pro celular que está com a impressora tirar o papel.
      if (!mod.estaConectada() && !mod.temImpressoraConhecida()) {
        const { error } = await supabase.from('pedidos_delivery')
          .update({ reimpressao_pedida_em: new Date().toISOString() }).eq('id', pedido.id)
        if (error) throw error
        alert('Pedido enviado pro celular da impressora. O papel sai lá em instantes (o Painel precisa estar aberto nele).')
        return
      }
      await mod.imprimirPedidoCelular(pedido, empresa)
    } catch (e) {
      alert('Impressora celular (Bluetooth): ' + (e?.message || e))
    }
  }

  // Auto-imprime um pedido novo. Se a térmica Bluetooth do CELULAR está conectada
  // (ou reconecta sozinha), imprime por ela e para aqui — assim o papel sai sozinho
  // sem precisar do botão 📱🖨️, e sem abrir o diálogo do navegador. Se não houver
  // Bluetooth (ex.: no PC), cai no caminho normal (app FWC → navegador).
  // Silencioso: no automático não mostra alerta se falhar (não atrapalha o painel).
  // A VEZ DE IMPRIMIR É DO PEDIDO, NÃO DO APARELHO (23/10/2026)
  //
  // A trava de "já imprimi" sempre foi local: o app Impressora FWC guarda num
  // arquivo da máquina dele, e aqui o navegador só se cala quando acha o app
  // NESTE computador. Loja com dois aparelhos (Agv Grill) tirava dois cupons do
  // mesmo pedido — cada um achava que era o único. Quem desempata agora é o
  // banco: o primeiro que reserva imprime.
  //
  // Pedir a vez SÓ na hora de imprimir de verdade. Se eu pedisse no começo da
  // função, o celular sem térmica (que desiste logo abaixo) levaria a vez embora
  // e o PC da loja não imprimiria nada.
  //
  // Falhou a chamada (internet oscilando)? Imprime assim mesmo: cupom repetido
  // incomoda, cupom que não sai perde pedido.
  async function minhaVezDeImprimir(pedido) {
    try {
      const { data, error } = await supabase
        .rpc('reservar_impressao', { p_pedido: pedido.id, p_quem: 'navegador' })
      return error ? true : data !== false
    } catch { return true }
  }

  async function autoImprimirPedido(pedido) {
    // Pedido ainda nao aceito nao vira papel (26/10/2026). Mesma regra do
    // app FWC: se a loja pode recusar, a cozinha nao pode ter comecado.
    // Quem usa aceite automatico confirma em um segundo e cai aqui de novo
    // ja como 'confirmado'. Balcao nasce confirmado e nem passa por isto.
    if (pedido?.status === 'aguardando') return
    let btConhecida = false
    try {
      const mod = await import('../utils/imprimirBluetooth')
      btConhecida = mod.temImpressoraConhecida() && mod.imprimeOrigem(pedido.origem)
      if (mod.estaConectada() || await mod.reconectarSilencioso()) {
        // Origem desligada NESTA impressora: não imprime aqui — e também não
        // cai no caminho de baixo, senão o "desligado" não desligaria nada.
        if (!mod.imprimeOrigem(pedido.origem)) return
        if (!await minhaVezDeImprimir(pedido)) return
        await mod.imprimirPedidoCelular(pedido, empresa)
        return
      }
    } catch { /* sem Bluetooth ou falhou — usa o caminho normal abaixo */ }
    // Este aparelho TEM térmica Bluetooth pareada mas ela não respondeu (caiu, ou
    // o Android suspendeu a aba). Antes o pedido virava nada, em silêncio — foi o
    // #586 do Marajó (06/11). Agora fica numa fila: tenta de novo sozinho a cada
    // poucos segundos e, enquanto não sai, aparece o aviso vermelho com o botão.
    if (btConhecida) {
      setPapelPendente(l => l.some(x => x.id === pedido.id) ? l : [...l, pedido])
      return
    }
    // Celular sem a térmica: a janela do Android por cima do Painel a cada
    // pedido novo atrapalha mais do que ajuda (ver semJanelaDoNavegador).
    if (semJanelaDoNavegador()) return
    if (!await minhaVezDeImprimir(pedido)) return
    imprimirCupom(pedido, empresa, { auto: true })
  }

  // Reimpressão MANUAL (botão 🖨️ dos pedidos finalizados). Igual ao auto, mas
  // mostra alerta se a Bluetooth falhar — é uma ação do usuário, ele quer saber.
  // No PC (sem Bluetooth) cai no caminho normal (app FWC → navegador).
  async function reimprimirPedido(pedido) {
    try {
      const mod = await import('../utils/imprimirBluetooth')
      if (mod.estaConectada() || await mod.reconectarSilencioso()) {
        await mod.imprimirPedidoCelular(pedido, empresa)
        return
      }
    } catch (e) {
      alert('Impressora celular (Bluetooth): ' + (e?.message || e))
      return
    }
    // Mesmo aviso do handleImprimir: cair no navegador em silêncio faz o
    // lojista achar que o botão ignorou a térmica da loja.
    const via = await imprimirCupom(pedido, empresa)
    if (via === 'navegador') {
      alert([
        'Não achei o app Impressora FWC neste computador.',
        '',
        'Abri a impressão pelo navegador. Se a térmica é a da loja, confira se o app',
        'Impressora FWC está aberto E LOGADO — sem login ele também não imprime sozinho.',
      ].join('\n'))
    }
  }

  // ── Religa a térmica Bluetooth assim que o gestor abre ────────────────────
  // Recarregar a página apaga a conexão BLE (ela vive na memória da aba). O
  // navegador ainda LEMBRA que este site pode falar com aquela impressora, então
  // dá pra religar sem pedir nada — mas alguém precisa mandar religar.
  //
  // Antes só o painel da Impressora fazia isso, e só se o dono abrisse aquela
  // aba. Quem dava F5 e ficava no Salão só descobria na hora de imprimir. Agora
  // a religada começa junto com o gestor, e o vigia do módulo assume daí.
  useEffect(() => {
    let sobrou = false
    try { sobrou = !!localStorage.getItem('bt_printer_id') } catch { /* ok */ }
    if (!sobrou) return
    import('../utils/imprimirBluetooth')
      .then(m => m.reconectarSilencioso())
      .catch(() => { /* sem Bluetooth neste aparelho */ })
  }, [])

  // ── Painel lateral direito (Impressora / Pedidos) ─────────
  // Lembra a seção aberta (ex.: Mesas) ao sair e voltar do gestor.
  const [painelDireito, setPainelDireito] = useState(() => {
    // 'pedidos' e 'hoje' foram removidos do rail — quem tinha um deles guardado
    // no navegador abriria o gestor numa gaveta vazia.
    try {
      const v = localStorage.getItem('gestor-painel-direito')
      return (v === 'pedidos' || v === 'hoje') ? null : (v || null)
    } catch { return null }
  }) // null | 'impressora' | 'salao' | 'caixa' | 'chat' | 'catalogo' | 'entregadores'
  const [subAbaSalao, setSubAbaSalao] = useState(() => {
    try { return localStorage.getItem('gestor-subaba-salao') || 'salao' } catch { return 'salao' }
  }) // dentro de Mesas: 'salao' | 'reservas' | 'mesas'
  useEffect(() => {
    try { painelDireito ? localStorage.setItem('gestor-painel-direito', painelDireito) : localStorage.removeItem('gestor-painel-direito') } catch { /* ignore */ }
  }, [painelDireito])
  useEffect(() => {
    try { localStorage.setItem('gestor-subaba-salao', subAbaSalao) } catch { /* ignore */ }
  }, [subAbaSalao])
  // Loja com o módulo Delivery oculto no Super Admin (ex.: Restaurante do Irmão):
  // não tem pedido de entrega, então nada de botão "Loja fechada", aviso vermelho,
  // busca/filtros de pedido nem Entregadores. A tela inicial é o salão (Mesas).
  const semDelivery = !!empresa && !moduloAtivo(empresa, 'delivery')
  useEffect(() => {
    if (semDelivery && !painelDireito && moduloAtivo(empresa, 'presencial')) setPainelDireito('salao')
  }, [semDelivery, painelDireito, empresa])
  const [larguraCupom, setLarguraCupom] = useState(() => {
    try { return JSON.parse(localStorage.getItem('painelConfig') || '{}').larguraCupom === '58mm' ? '58mm' : '80mm' }
    catch { return '80mm' }
  })
  const [somAtivo, setSomAtivo] = useState(somAtivoConfig)
  // iPhone: o som só liga depois de um toque. Enquanto o aparelho não liberou,
  // aparece o aviso "toque pra ligar o som" — antes o pedido chegava mudo e
  // ninguém sabia por quê (relato do Wilde, 05/11).
  const [somTravado, setSomTravado] = useState(false)

  // Pedidos que NÃO saíram na térmica Bluetooth deste aparelho porque ela estava
  // desligada/desconectada. Tenta de novo sozinho; se não der, o aviso vermelho
  // pede um toque (religar exige gesto no Android).
  const [papelPendente, setPapelPendente] = useState([])
  useEffect(() => {
    if (!papelPendente.length) return
    let rodando = false
    const t = setInterval(async () => {
      if (rodando) return
      rodando = true
      try {
        const mod = await import('../utils/imprimirBluetooth')
        if (!(mod.estaConectada() || await mod.reconectarSilencioso())) return
        for (const p of papelPendente) {
          if (await minhaVezDeImprimir(p)) await mod.imprimirPedidoCelular(p, empresa)
        }
        setPapelPendente([])
      } catch { /* tenta na próxima */ } finally { rodando = false }
    }, 8000)
    return () => clearInterval(t)
  }, [papelPendente, empresa])
  async function imprimirPendentesAgora() {
    try {
      const mod = await import('../utils/imprimirBluetooth')
      for (const p of papelPendente) await mod.imprimirPedidoCelular(p, empresa)
      setPapelPendente([])
    } catch (e) {
      alert('Impressora celular (Bluetooth): ' + (e?.message || e))
    }
  }
  useEffect(() => {
    prepararSom()
    const t = setInterval(() => setSomTravado(somBloqueado()), 1500)
    return () => clearInterval(t)
  }, [])
  const [cupomCfg, setCupomCfg] = useState(() => {
    try { return JSON.parse(localStorage.getItem('painelConfig') || '{}').cupom || {} }
    catch { return {} }
  })
  const [historico, setHistorico] = useState([])
  const [loadingHist, setLoadingHist] = useState(false)
  // Concluídos do dia
  const [concluidosHoje, setConcluidosHoje] = useState([])
  const [mesasFechadasHoje, setMesasFechadasHoje] = useState([]) // G3: mesas com conta fechada hoje
  const [canceladosHoje, setCanceladosHoje] = useState([])
  // Entregadores — estatísticas e histórico por motoboy
  const [entregasConcluidas, setEntregasConcluidas] = useState([])
  const [confirmar, avisoConfirmar] = useConfirmar()
  const [entregadorSel, setEntregadorSel] = useState(null)
  // Dados do acerto que está sendo fechado (null = modal fechado).
  const [acertoAberto, setAcertoAberto] = useState(null)
  // Filtro por forma de recebimento no acerto do entregador (null = tudo).
  // Fica aqui fora porque o painel inteiro remonta a cada atualização da lista
  // de pedidos: guardado lá dentro, o filtro se perdia sozinho a cada 40s.
  const [filtroForma, setFiltroForma] = useState(null)
  const [periodoEnt, setPeriodoEnt] = useState('hoje') // filtro de data do histórico do entregador (começa em Hoje)
  // Filtro do quadro — null = todas as colunas; ou 'aceitar'|'cozinha'|'entrega'|'concluidos'
  // Persistem no localStorage: ao sair e voltar da tela, mantêm o filtro escolhido.
  const [filtroColuna, setFiltroColuna] = useState(() => {
    try { const v = localStorage.getItem('pp-filtro-coluna'); return v ? v : null } catch { return null }
  })
  const [filtroOrigem, setFiltroOrigem] = useState(() => {
    // 'mesa' saiu do total de pedidos (fica só na seção Mesas) — ignora filtro antigo salvo.
    try { const v = localStorage.getItem('pp-filtro-origem'); return (v && v !== 'mesa') ? v : null } catch { return null }
  }) // WhatsApp/App/iFood/Balcão/Cardápio; null = todas
  useEffect(() => {
    try { filtroColuna ? localStorage.setItem('pp-filtro-coluna', filtroColuna) : localStorage.removeItem('pp-filtro-coluna') } catch {}
  }, [filtroColuna])
  useEffect(() => {
    try { filtroOrigem ? localStorage.setItem('pp-filtro-origem', filtroOrigem) : localStorage.removeItem('pp-filtro-origem') } catch {}
  }, [filtroOrigem])
  // Busca de pedido pelo código/nº, código iFood, nome ou telefone do cliente
  const [buscaPedido, setBuscaPedido] = useState('')
  // Caixa de entrada (chat com clientes) — a loja responde aqui
  const [chatMsgs, setChatMsgs]       = useState([])
  const [chatAberto, setChatAberto]   = useState(null)   // "canal|cliente_ref"
  const [chatAviso, setChatAviso]     = useState(null)   // saiu no WhatsApp? (ver enviarChat)
  const [chatTexto, setChatTexto]     = useState('')
  const [enviandoChat, setEnviandoChat] = useState(false)
  // Procurar conversa pelo número (ou nome) do cliente. A caixa carrega só o
  // dia de hoje — quem procura um número precisa achar o de ontem também, então
  // a busca vai no banco e o que ela traz entra na lista junto (chatMsgsBusca).
  const [buscaChat, setBuscaChat]         = useState('')
  const [chatMsgsBusca, setChatMsgsBusca] = useState([])
  const [buscandoChat, setBuscandoChat]   = useState(false)
  // Robô pausado no número da conversa aberta? É o que decide mostrar o
  // "Devolver pro robô" dentro da conversa — depois de responder, o chamado
  // fecha e o card com os botões some, mas a conversa continua na tela.
  const telaGrande = useTelaGrande()
  const [botPausado, setBotPausado] = useState(false)
  // A loja usa robô pra responder? Quem atende tudo na mão não tem pra quem
  // "devolver a conversa" — o botão só confundia, e o aviso de "robô calado"
  // falava de um robô que nunca existiu nessa loja.
  const [roboLigado, setRoboLigado] = useState(false)
  // Sacola que o ATENDENTE monta dentro da conversa (ver SacolaNoChat).
  const [sacolaChat, setSacolaChat] = useState([])
  const [enviandoLista, setEnviandoLista] = useState(false)  // mandando os sabores no chat

  // A sacola montada na conversa fica guardada no navegador. Quem atende sai do
  // painel no meio do pedido (despausar um produto que acabou, conferir preço) e
  // voltava com a sacola vazia, tendo que remontar tudo de novo.
  //
  // Guardada POR CONVERSA: a sacola de um cliente não pode aparecer na do outro.
  // Some sozinha em 12h — sacola de ontem não serve pra ninguém.
  const chaveSacola = empresa?.id ? `sacola-chat-${empresa.id}` : null
  const VALIDADE_SACOLA = 12 * 60 * 60 * 1000

  function sacolaGuardada(conversa) {
    if (!chaveSacola || !conversa) return []
    try {
      const d = JSON.parse(localStorage.getItem(chaveSacola) || 'null')
      const g = d?.[conversa]
      if (g?.itens?.length && Date.now() - (g.ts ?? 0) < VALIDADE_SACOLA) return g.itens
    } catch { /* rascunho inválido */ }
    return []
  }

  useEffect(() => {
    if (!chaveSacola || !chatAberto) return
    try {
      const d = JSON.parse(localStorage.getItem(chaveSacola) || 'null') ?? {}
      const limite = Date.now() - VALIDADE_SACOLA
      const novo = {}
      for (const [k, v] of Object.entries(d)) if ((v?.ts ?? 0) > limite) novo[k] = v
      if (sacolaChat.length) novo[chatAberto] = { itens: sacolaChat, ts: Date.now() }
      else delete novo[chatAberto]
      localStorage.setItem(chaveSacola, JSON.stringify(novo))
    } catch { /* sem espaço: paciência, a sacola na tela continua valendo */ }
  }, [chaveSacola, chatAberto, sacolaChat])
  // Painel da sacola colado na conversa (só no PC).
  const [sacolaLateral, setSacolaLateral] = useState(false)
  // Largura da sacola, arrastada pela borda. Cada balcão tem um monitor e um
  // jeito de trabalhar: quem monta pedido grande quer a sacola larga, quem só
  // confere quer ela fina e a conversa inteira à vista. Fica guardada no
  // navegador — arrastar toda vez que abre seria pior que não ter.
  // 0 = ainda não arrastou: vale a largura automática (min(580px, 40vw)).
  const [larguraSacola, setLarguraSacola] = useState(() => {
    try { return Number(localStorage.getItem('gestor-sacola-largura')) || 0 } catch { return 0 }
  })
  const arrastandoSacola = useRef(null)
  // Pointer events, não mouse: pega mouse e caneta do mesmo jeito, e o
  // setPointerCapture faz o arrasto continuar mesmo quando o cursor passa por
  // cima da conversa (senão solta sozinho no meio do caminho).
  function comecarArrastoSacola(e) {
    e.preventDefault()
    // `direita` é a borda que NÃO se mexe (a sacola está colada na conversa).
    // O teto sai dela, não da largura da janela: medindo pela janela, a sacola
    // podia crescer até começar fora da tela, à esquerda.
    const r = e.currentTarget.parentElement?.getBoundingClientRect()
    arrastandoSacola.current = {
      x0: e.clientX, w0: r?.width ?? 580, direita: r?.right ?? window.innerWidth, ultima: 0,
    }
    try { e.currentTarget.setPointerCapture?.(e.pointerId) } catch { /* sem captura: o arrasto ainda funciona */ }
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'
  }
  function arrastarSacola(e) {
    const a = arrastandoSacola.current
    if (!a) return
    // A sacola está ancorada à DIREITA (colada na conversa): puxar o mouse pra
    // esquerda ALARGA. Por isso a conta é invertida.
    const bruta = a.w0 + (a.x0 - e.clientX)
    // Piso: abaixo de 320px as duas colunas do + Vender não cabem. Teto: a
    // borda esquerda tem que parar antes do fim da tela, senão o topo do
    // painel (título e o X de fechar) some pra fora e não dá mais pra fechar.
    const teto = Math.max(360, a.direita - 60)
    const nova = Math.round(Math.min(teto, Math.max(320, bruta)))
    a.ultima = nova
    setLarguraSacola(nova)
  }
  function soltarSacola(e) {
    const a = arrastandoSacola.current
    if (!a) return
    arrastandoSacola.current = null
    try { e.currentTarget?.releasePointerCapture?.(e.pointerId) } catch { /* ignore */ }
    document.body.style.cursor = ''
    document.body.style.userSelect = ''
    if (a.ultima) { try { localStorage.setItem('gestor-sacola-largura', String(a.ultima)) } catch { /* ignore */ } }
  }
  // Dois cliques na alça devolvem a largura de fábrica.
  function resetarLarguraSacola() {
    setLarguraSacola(0)
    try { localStorage.removeItem('gestor-sacola-largura') } catch { /* ignore */ }
  }
  const [enviandoSacola, setEnviandoSacola] = useState(false)
  const [salvandoPedidoChat, setSalvandoPedidoChat] = useState(false)
  // Cliente que pediu atendente no WhatsApp: o robô não inventa resposta, chama
  // gente. Toca AQUI, no gestor — é a tela que fica aberta no balcão.
  const { chamados, atender: atenderChamado, silenciados: chamadosSilenciados, silenciar: silenciarChamado } = useChamados(empresa?.id, moduloVisivel(empresa, 'whatsapp'), somAtivo && moduloAtivo(empresa, 'alarme_chamado'))

  // Robô ligado = o vendedor de IA ou a resposta automática do link. Um dos dois
  // basta; nenhum dos dois quer dizer que a conversa é 100% humana.
  useEffect(() => {
    if (!empresa?.id) { setRoboLigado(false); return }
    let vivo = true
    ;(async () => {
      const { data } = await supabase.from('whatsapp_config')
        .select('ativo, ia_ativo, resposta_link_ativo')
        .eq('empresa_id', empresa.id).maybeSingle()
      if (vivo) {
        setRoboLigado(data?.ativo !== false
          && (data?.ia_ativo === true || data?.resposta_link_ativo === true))
      }
    })()
    return () => { vivo = false }
  }, [empresa?.id])
  // Catálogo (pausar/ativar itens da loja online)
  const [catalogo, setCatalogo] = useState([])
  const [complementosPorProduto, setComplementosPorProduto] = useState({}) // produtoId -> [grupos] (pausáveis)
  // { grupo_id: [nomes dos produtos que usam] }. A lista compartilhada era
  // INVISÍVEL: a dona da CDBom pausava um sabor no balde e mudava na caixa
  // junto, sem a tela dizer em lugar nenhum que a lista era a mesma (17/10/2026).
  const [usoDaLista, setUsoDaLista] = useState({})
  const [separandoLista, setSeparandoLista] = useState(null)
  const [catExpandido, setCatExpandido] = useState(() => new Set())        // produtos com complementos abertos
  const [catCatsAbertas, setCatCatsAbertas] = useState(() => new Set())    // categorias abertas (nascem fechadas)
  const [loadingCatalogo, setLoadingCatalogo] = useState(false)
  const [buscaCatalogo, setBuscaCatalogo] = useState('')
  const [ordemCategorias, setOrdemCategorias] = useState({})
  const [pausandoId, setPausandoId] = useState(null)
  // Entrada de estoque pelo próprio Catálogo: quem pausa o item porque acabou é
  // a mesma pessoa que o repõe depois. Obrigar a sair daqui e ir numa tela de
  // estoque é o que fazia ninguém lançar. SÓ SOMA — tirar sem vender tem que
  // dizer o motivo, e isso mora no Financeiro (mesma regra da /entrada-estoque).
  const [saldoEstoque, setSaldoEstoque] = useState({})   // produto_id -> quantidade atual
  const [entradaAberta, setEntradaAberta] = useState(null) // produto_id com o campo aberto
  const [entradaQtd, setEntradaQtd] = useState('')
  const [salvandoEntrada, setSalvandoEntrada] = useState(false)
  const [erroEntrada, setErroEntrada] = useState(null)
  // Baixa por desperdício (garrafa que caiu, prato que estragou). Vai pro
  // "Custos imprevistos de hoje" no Financeiro e tira do estoque, tudo pela
  // rpc imprevisto_registrar — ela é quem exige o motivo e carimba a hora.
  // O atendente não precisa abrir o Financeiro: lança aqui e segue servindo.
  const [baixaAberta, setBaixaAberta] = useState(null)
  const [baixaQtd, setBaixaQtd] = useState('1')
  const [baixaMotivo, setBaixaMotivo] = useState('')
  const [salvandoBaixa, setSalvandoBaixa] = useState(false)
  const [erroBaixa, setErroBaixa] = useState(null)
  const [okBaixa, setOkBaixa] = useState(null)   // { produtoId, texto } — a tal mensagem verde
  function patchPainelConfig(patch) {
    try {
      const cfg = JSON.parse(localStorage.getItem('painelConfig') || '{}')
      Object.assign(cfg, patch)
      localStorage.setItem('painelConfig', JSON.stringify(cfg))
    } catch {
      localStorage.setItem('painelConfig', JSON.stringify(patch))
    }
  }

  function escolherLargura(v) { setLarguraCupom(v); patchPainelConfig({ larguraCupom: v }) }
  function toggleSom() {
    const novo = !somAtivo
    setSomAtivo(novo)
    patchPainelConfig({ somAtivo: novo })
    // Vale na hora: desligar cala a campainha que já está tocando, e religar
    // com pedido esperando volta a tocar (senão o pedido fica mudo até o próximo).
    if (!novo) pararLoopSom()
    else {
      // Ligar o som é um toque do usuário: aproveita pra destravar o áudio do
      // aparelho e pedir a autorização de notificação (a janelinha "Permitir")
      // onde o navegador oferece.
      prepararSom()
      try {
        if (typeof Notification !== 'undefined' && Notification.permission === 'default') Notification.requestPermission()
      } catch { /* sem suporte (iPhone no app não tem) */ }
      if (pedidos.some(p => p.status === 'aguardando')) iniciarLoopSom()
    }
  }
  function setCupom(patch) {
    setCupomCfg(prev => {
      const novo = { ...prev, ...patch }
      patchPainelConfig({ cupom: novo })
      return novo
    })
  }

  function imprimirTeste() {
    imprimirCupom({
      numero_pedido: 'TESTE',
      created_at: new Date().toISOString(),
      tipo_entrega: 'entrega',
      cliente_nome: 'Cliente Teste',
      cliente_telefone: '(00) 00000-0000',
      endereco_rua: 'Rua Exemplo', endereco_numero: '123',
      endereco_bairro: 'Centro', endereco_cidade: 'Cidade',
      itens: [{ nome: 'Produto A', qtd: 2, preco: 5 }, { nome: 'Produto B', qtd: 1, preco: 3.5 }],
      subtotal: 13.5, taxa_entrega: 5, total: 18.5,
      forma_pagamento: 'dinheiro', troco_para: 50,
      observacoes: 'Cupom de teste de impressão', codigo_entrega: '0000',
    }, empresa)
  }

  // Gera e baixa um atalho .bat que abre o gestor no Chrome com impressão
  // silenciosa (--kiosk-printing). O cliente dá 2 cliques e imprime sozinho,
  // sem instalar nada e sem a janela de impressão travar.
  function baixarAtalhoImpressao() {
    const url = 'https://gestor.fwcinter.com/painel'
    const linhas = [
      '@echo off',
      'title Gestor FWC - impressao automatica',
      'rem Deixe a impressora termica como PADRAO no Windows. De 2 cliques neste atalho.',
      'set "PROF=%USERPROFILE%\\gestor-fwc"',
      'if exist "%ProgramFiles%\\Google\\Chrome\\Application\\chrome.exe" (',
      `  start "" "%ProgramFiles%\\Google\\Chrome\\Application\\chrome.exe" --kiosk-printing --user-data-dir="%PROF%" "${url}"`,
      ') else if exist "%ProgramFiles(x86)%\\Google\\Chrome\\Application\\chrome.exe" (',
      `  start "" "%ProgramFiles(x86)%\\Google\\Chrome\\Application\\chrome.exe" --kiosk-printing --user-data-dir="%PROF%" "${url}"`,
      ') else (',
      `  start "" chrome --kiosk-printing --user-data-dir="%PROF%" "${url}"`,
      ')',
    ]
    const blob = new Blob(['﻿' + linhas.join('\r\n')], { type: 'application/octet-stream' })
    const href = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = href
    a.download = 'Gestor FWC - impressao automatica.bat'
    document.body.appendChild(a)
    a.click()
    a.remove()
    URL.revokeObjectURL(href)
  }

  const carregarHistorico = useCallback(async () => {
    if (!empresa) return
    setLoadingHist(true)
    const { data } = await supabase
      .from('pedidos_delivery')
      .select('*')
      .eq('empresa_id', empresa.id)
      .in('status', ['entregue', 'cancelado'])
      .order('created_at', { ascending: false })
      .limit(40)
    // Pago e cancelado entra sempre, mesmo que já tenha saído dos 40 últimos.
    const { data: pagos } = await supabase
      .from('pedidos_delivery')
      .select('*')
      .eq('empresa_id', empresa.id)
      .eq('status', 'cancelado')
      .or('pix_status.in.(pago,reembolsado),mp_payment_status.in.(approved,refunded)')
      .order('created_at', { ascending: false })
      .limit(100)
    const juntos = new Map([...(data || []), ...(pagos || [])].map(p => [p.id, p]))
    setHistorico([...juntos.values()]
      .sort((a, b) => new Date(b.created_at) - new Date(a.created_at)))
    setLoadingHist(false)
  }, [empresa])

  useEffect(() => {
    if (painelDireito === 'pedidos') carregarHistorico()
  }, [painelDireito, carregarHistorico])

  // ── Entregadores: entregas já concluídas (para contagem + histórico) ──
  const carregarEntregasConcluidas = useCallback(async () => {
    if (!empresa) return
    const { data } = await supabase
      .from('pedidos_delivery')
      .select('id, numero_pedido, cliente_nome, total, taxa_entrega, valor_entregador, valor_entregador_calculado, valor_entregador_origem, forma_pagamento, pagamentos, pix_status, created_at, entregador_id, origem, endereco_rua, endereco_numero, endereco_bairro, endereco_cidade, endereco_lat, endereco_lng, entregador_pago, entregador_pago_em')
      .eq('empresa_id', empresa.id)
      .eq('status', 'entregue')
      .not('entregador_id', 'is', null)
      .order('created_at', { ascending: false })
      .limit(500)
    setEntregasConcluidas(data ?? [])
  }, [empresa])

  // Marca corridas como PAGAS ao entregador (acerto da taxa). Otimista + persiste.
  // Fecha o acerto: marca as corridas e, quando saiu dinheiro da gaveta, lança
  // a sangria no caixa ABERTO. Sem caixa aberto a sangria não tem onde entrar —
  // aí o acerto acontece mesmo assim (o entregador não pode ficar esperando) e
  // o dono é avisado pra lançar na mão depois.
  async function fecharAcertoEntregador({ ids, sangria, nome, caixaId, encosto = 0, entregadorId = null }) {
    await pagarCorridas(ids)
    if (encosto > 0 && entregadorId) await pagarEncosto(entregadorId, encosto)
    if (sangria > 0.004) {
      if (!caixaId) {
        window.alert(`Corridas marcadas como pagas.\n\nMas não há caixa aberto, então a sangria de ${fmt(sangria)} não foi lançada. Abra o caixa e lance a sangria na mão.`)
        setAcertoAberto(null)
        return
      }
      const { error } = await supabase.from('caixa_movimentos').insert({
        caixa_id: caixaId,
        tipo: 'sangria',
        valor: Number(sangria.toFixed(2)),
        forma: 'dinheiro',
        observacao: `Pagamento entregador ${nome} — ${ids.length} corrida${ids.length > 1 ? 's' : ''}${encosto > 0 ? ' + encosto' : ''}`,
        created_by: profile?.id,
      })
      if (error) window.alert(`Corridas marcadas como pagas, mas a sangria de ${fmt(sangria)} falhou: ${error.message}\n\nLance na mão no Caixa.`)
    }
    setAcertoAberto(null)
  }

  // ── Encosto do motoboy: valor garantido do dia, somado as corridas ──
  // O padrao fica no cadastro dele (profiles.entregador_encosto); este mapa
  // so tem os dias com registro (valor mudado pelo dono e/ou ja pago).
  const [encostos, setEncostos] = useState({})   // entregador_id -> { valor, pago }
  const hojeYmd = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' })
  const carregarEncostos = useCallback(async () => {
    if (!empresa) return
    const { data } = await supabase.from('entregador_encosto_dia')
      .select('entregador_id, valor, pago').eq('empresa_id', empresa.id).eq('data', hojeYmd())
    setEncostos(Object.fromEntries((data ?? []).map(r => [r.entregador_id, { valor: Number(r.valor), pago: !!r.pago }])))
  }, [empresa])
  async function gravarEncosto(entregadorId, valor, pago = false) {
    const agora = new Date().toISOString()
    setEncostos(prev => ({ ...prev, [entregadorId]: { valor, pago } }))
    const { error } = await supabase.from('entregador_encosto_dia').upsert({
      empresa_id: empresa.id, entregador_id: entregadorId, data: hojeYmd(), valor, pago, pago_em: pago ? agora : null,
    }, { onConflict: 'entregador_id,data' })
    if (error) { window.alert('Não consegui salvar o encosto: ' + error.message); carregarEncostos() }
  }
  const pagarEncosto = (entregadorId, valor) => gravarEncosto(entregadorId, valor, true)
  function editarEncosto(ent, valorAtual) {
    const txt = window.prompt(`Encosto de hoje do ${ent?.nome || 'entregador'} (R$):`, String(valorAtual).replace('.', ','))
    if (txt == null) return
    const v = Math.round(parseFloat(String(txt).replace(',', '.')) * 100) / 100
    if (!Number.isFinite(v) || v < 0) { window.alert('Valor inválido.'); return }
    gravarEncosto(ent.id, v, false)
  }

  async function pagarCorridas(ids) {
    if (!ids?.length) return
    const agora = new Date().toISOString()
    setEntregasConcluidas(prev => prev.map(p => (ids.includes(p.id) ? { ...p, entregador_pago: true, entregador_pago_em: agora } : p)))
    await supabase.from('pedidos_delivery').update({ entregador_pago: true, entregador_pago_em: agora }).in('id', ids)
  }

  useEffect(() => {
    // Fechou o painel? O mapa volta fechado. Senão ele reabria sozinho na
    // próxima visita e a economia de mapa ia embora sem ninguém perceber.
    if (painelDireito !== 'entregadores') { setMapaAberto(false); return }
    setEntregadorSel(null); carregarEntregasConcluidas(); carregarEncostos()
  }, [painelDireito, carregarEntregasConcluidas, carregarEncostos])

  // ── Onde os motoboys estão agora (mig 0245) ─────────────────
  // O app do entregador grava a posição enquanto está aberto — e ele abre a
  // cada confirmação de entrega. Aqui a gente só lê, e SEMPRE mostra de quando
  // é o ponto: pino sem hora vira motoboy parado na cabeça de quem olha.
  const [posEntregadores, setPosEntregadores] = useState({})
  const [posAgora, setPosAgora] = useState(() => Date.now())
  // O MAPA SÓ ABRE SE PEDIREM.
  //
  // Os quadradinhos do mapa vêm do OpenStreetMap, que é comunitário e tem
  // limite de uso. Mapa aberto a noite toda em toda loja é pedido de bloqueio —
  // e no dia em que bloqueiam, fica cinza pra todo mundo sem aviso. Quem quer
  // ver onde o motoboy está clica; quem só quer saber se ele está andando lê o
  // "há X min" no card, que não custa nada lá fora.
  const [mapaAberto, setMapaAberto] = useState(false)
  useEffect(() => {
    if (painelDireito !== 'entregadores' || !empresa?.id) return
    let vivo = true
    async function ler() {
      const { data } = await supabase.from('entregador_posicoes')
        .select('entregador_id, lat, lng, precisao_m, atualizado_em, modo')
        .eq('empresa_id', empresa.id)
      if (!vivo) return
      setPosEntregadores(Object.fromEntries((data ?? []).map(p => [p.entregador_id, p])))
      // O relógio anda junto com a leitura: assim o "há X min" é calculado com
      // um valor que veio do estado, e não de um Date.now() no meio do render.
      setPosAgora(Date.now())
    }
    ler()
    // Com o mapa aberto o pino tem que andar; fechado, o "há X min" do card
    // aguenta bem um minuto de atraso.
    const id = setInterval(ler, mapaAberto ? 20_000 : 60_000)
    return () => { vivo = false; clearInterval(id) }
  }, [painelDireito, empresa?.id, mapaAberto])
  const [mapaEntregador, setMapaEntregador] = useState(null) // { entregador, pos, paradas }

  // ── Concluídos do dia (vendas finalizadas hoje) ─────────────
  const carregarConcluidosHoje = useCallback(async () => {
    if (!empresa) return
    const inicio = new Date()
    inicio.setHours(0, 0, 0, 0)
    const { data } = await supabase
      .from('pedidos_delivery')
      .select('*')
      .eq('empresa_id', empresa.id)
      .in('status', ['entregue', 'cancelado'])
      .gte('created_at', inicio.toISOString())
      .order('created_at', { ascending: false })
    const todos = data || []
    setConcluidosHoje(todos.filter(p => p.status === 'entregue'))
    // Cancelado hoje = cancelado HOJE, mesmo que o pedido seja de ontem/agendado
    // (antes só entrava quem foi CRIADO hoje e o resto sumia).
    // O "dia" dos cancelados vira às 6h, não à meia-noite (Wilde, 25/12/2026): loja
    // que fecha de madrugada via os cancelados da noite sumirem às 00h, e os de
    // ontem que o iFood atualizou depois da meia-noite grudavam na coluna o dia todo.
    // Antes das 6h ainda vale o dia que começou às 6h de ontem.
    const inicioCanc = new Date()
    inicioCanc.setHours(6, 0, 0, 0)
    if (inicioCanc > new Date()) inicioCanc.setDate(inicioCanc.getDate() - 1)
    const { data: canc } = await supabase
      .from('pedidos_delivery')
      .select('*')
      .eq('empresa_id', empresa.id)
      .eq('status', 'cancelado')
      .gte('updated_at', inicioCanc.toISOString())
      .order('updated_at', { ascending: false })
    setCanceladosHoje(canc || [])

    // G3 — mesas (comandas) com conta fechada hoje também entram nos concluídos
    const { data: mesas } = await supabase
      .from('comandas')
      .select('id, numero_mesa, tipo, nome_cliente, total, forma_pagamento, fechada_at')
      .eq('empresa_id', empresa.id)
      .eq('status', 'fechada')
      .gte('fechada_at', inicio.toISOString())
      .order('fechada_at', { ascending: false })
    setMesasFechadasHoje(mesas ?? [])
  }, [empresa])

  // Carrega a coluna "Concluídos" do quadro assim que o painel abre
  useEffect(() => { carregarConcluidosHoje() }, [carregarConcluidosHoje])

  // ── Chat: carrega mensagens e escuta em tempo real ──────────
  useEffect(() => {
    if (!empresa) return
    let ativo = true
    // Loja com o módulo WhatsApp oculto (Super Admin) não atende o zap pelo
    // gestor: nem busca nem escuta essas mensagens. O chat do App e da Loja
    // Online continua, porque ali o cliente não tem outro caminho.
    const comZap = moduloVisivel(empresa, 'whatsapp')
    ;(async () => {
      // Só as conversas de HOJE — as de dias anteriores não aparecem no gestor.
      const inicioHoje = new Date(); inicioHoje.setHours(0, 0, 0, 0)

      // App e Loja Online: tudo. Ali o cliente não tem outro caminho pra falar
      // com a loja — se não aparecer aqui, não aparece em lugar nenhum.
      const { data: internas } = await supabase
        .from('mensagens_chat')
        .select('*')
        .eq('empresa_id', empresa.id)
        .neq('canal', 'whatsapp')
        .gte('created_at', inicioHoje.toISOString())
        .order('created_at', { ascending: true })
        .limit(500)

      // WhatsApp: só a conversa em que a LOJA falou.
      //
      // O WhatsApp da loja é atendido no celular dela (coexistência). Espelhando
      // TUDO, a caixa virava mão única: na CDBom deu 476 não lidas num dia, de
      // gente que já tinha sido atendida. Pior: enchia o teto da consulta e
      // empurrava pra fora as mensagens do App e da Loja Online, que são as que
      // ninguém mais responde.
      //
      // "A loja falou" conta os três jeitos: pelo gestor, pelo Portal e pelo
      // celular dela (o webhook espelha o fromMe desde 09/09/2026). Antes só os
      // dois primeiros chegavam aqui, e quem era atendido no aparelho sumia do
      // gestor — a CDBom via a conversa inteira no Portal e nada aqui, que é
      // justamente onde dá pra montar o pedido junto com o cliente.
      //
      // Teto alto e do mais NOVO pro mais velho: a loja passa de 300 falas num
      // dia, e cortar pelo começo derrubava a conversa que acabou de chegar.
      const { data: daLoja } = comZap ? await supabase
        .from('mensagens_chat')
        .select('cliente_ref')
        .eq('empresa_id', empresa.id)
        .eq('canal', 'whatsapp')
        .eq('remetente', 'loja')
        .gte('created_at', inicioHoje.toISOString())
        .order('created_at', { ascending: false })
        .limit(2000) : { data: [] }
      const refsAbertas = [...new Set((daLoja ?? []).map(r => r.cliente_ref).filter(Boolean))]
      let doZap = []
      if (refsAbertas.length) {
        const { data } = await supabase
          .from('mensagens_chat')
          .select('*')
          .eq('empresa_id', empresa.id)
          .eq('canal', 'whatsapp')
          .in('cliente_ref', refsAbertas)
          .gte('created_at', inicioHoje.toISOString())
          .order('created_at', { ascending: false })
          .limit(2000)
        doZap = data ?? []
      }
      const todas = [...(internas ?? []), ...doZap]
        .sort((x, y) => new Date(x.created_at) - new Date(y.created_at))
      if (ativo) setChatMsgs(todas)
    })()
    const canal = supabase
      .channel(`chat_${empresa.id}`)
      .on('postgres_changes',
        { event: '*', schema: 'public', table: 'mensagens_chat', filter: `empresa_id=eq.${empresa.id}` },
        payload => {
          if (!comZap && payload.new?.canal === 'whatsapp') return
          if (payload.eventType === 'INSERT') {
            setChatMsgs(prev => prev.some(m => m.id === payload.new.id) ? prev : [...prev, payload.new])
          } else if (payload.eventType === 'UPDATE') {
            setChatMsgs(prev => prev.map(m => m.id === payload.new.id ? payload.new : m))
          }
        })
      .subscribe()
    return () => { ativo = false; canal.unsubscribe() }
  }, [empresa])

  // ── Alterações de pedido esperando resposta ─────────────────────────────
  //
  // Cliente pediu pra mudar um pedido que já está aqui dentro (mig 0250). Não é
  // venda nova: é um pedido que pode já estar sendo preparado, e alguém precisa
  // dizer se ainda dá tempo.
  //
  // Os três estados moram AQUI, coladinhos em quem os usa. Estavam 600 linhas
  // abaixo, junto das abas da sacola, e o efeito lá de baixo lia `alteracoes`
  // no array de dependências — que é avaliado durante o RENDER, antes da
  // declaração existir. Deu "Cannot access before initialization" e a tela do
  // gestor da Saidera não abria (09/09/2026).
  const [alteracoes, setAlteracoes] = useState([])
  const [decidindoAlt, setDecidindoAlt] = useState(null)   // id em processamento
  const [recusandoAlt, setRecusandoAlt] = useState(null)   // alteração no popup do motivo
  // Botão voltar do celular fecha o card aberto em detalhe e o popup do motivo.
  useVoltarFecha(!!pedidoDetalhe, () => setPedidoDetalhe(null))
  useVoltarFecha(!!recusandoAlt, () => setRecusandoAlt(null))
  // Quem já tocou a campainha. Sem isto, recarregar a lista faria a mesma
  // mudança tocar de novo a cada evento do tempo real.
  const anunciadasRef = useRef(new Set())

  // Carga + tempo real. A campainha toca no INSERT, e é um som próprio
  // (tocarSomAlteracao): igual ao de pedido novo, a pessoa aceitaria no
  // automático achando que é venda chegando.
  const carregarAlteracoes = useCallback(async () => {
    if (!empresa?.id) return
    const { data } = await supabase
      .from('pedido_alteracoes')
      .select('*')
      .eq('empresa_id', empresa.id)
      .eq('status', 'pendente')
      .gt('expira_em', new Date().toISOString())
      .order('created_at', { ascending: true })
    setAlteracoes(data ?? [])
  }, [empresa])

  useEffect(() => { carregarAlteracoes() }, [carregarAlteracoes])

  useEffect(() => {
    if (!empresa?.id) return
    const canal = supabase
      .channel(`alteracoes_${empresa.id}`)
      .on('postgres_changes',
        { event: '*', schema: 'public', table: 'pedido_alteracoes', filter: `empresa_id=eq.${empresa.id}` },
        payload => {
          // A campainha toca quando a mudança fica PRONTA PRA DECIDIR, não
          // quando a linha nasce.
          //
          // Alteração de pedido pago online nasce 'aguardando_pagamento': tocar
          // no INSERT chamaria a loja pra uma mudança que ela nem pode ver, e
          // depois, quando o PIX caísse (um UPDATE), não tocaria nada — que é
          // o buraco que apareceu no teste real.
          //
          // O `ref` guarda quem já foi anunciado: assim vale pro caminho direto
          // (nasce 'pendente') e pro pago (vira 'pendente' depois), sem tocar
          // duas vezes pela mesma.
          if (payload.new?.status === 'pendente' && !anunciadasRef.current.has(payload.new.id)) {
            anunciadasRef.current.add(payload.new.id)
            if (somAtivoConfig()) tocarSomAlteracao()
          }
          carregarAlteracoes()
        })
      .subscribe()
    return () => { supabase.removeChannel(canal) }
  }, [empresa, carregarAlteracoes])

  // Vencida some da tela sozinha: o card ficaria lá oferecendo um aceite que o
  // banco já vai recusar, e quem está no balcão clicaria à toa.
  useEffect(() => {
    if (alteracoes.length === 0) return
    const t = setInterval(() => {
      setAlteracoes(prev => prev.filter(a => new Date(a.expira_em) > new Date()))
    }, 10_000)
    return () => clearInterval(t)
  }, [alteracoes.length])

  // Aceitar ou recusar. O aviso pro cliente sai daqui: ele está com a tela do
  // pedido aberta esperando, e no WhatsApp é onde ele realmente olha.
  async function decidirAlteracao(alt, aceitar, motivo = null) {
    if (decidindoAlt) return
    setDecidindoAlt(alt.id)
    const { data, error } = await supabase.rpc('decidir_alteracao_pedido', {
      p_alteracao_id: alt.id, p_aceitar: aceitar, p_motivo: motivo,
    })
    setDecidindoAlt(null)
    setRecusandoAlt(null)
    if (error) {
      // A tranca do banco fala em português por design — mostrar cru é melhor
      // que "erro inesperado", porque a mensagem diz o que fazer.
      alert(error.message)
      carregarAlteracoes()
      return
    }
    setAlteracoes(prev => prev.filter(a => a.id !== alt.id))
    carregarPedidos()

    const ped = [...pedidos, ...concluidosHoje].find(p => p.id === alt.pedido_id)
    const tel = String(ped?.cliente_telefone ?? '').replace(/\D/g, '')

    // ── Já pagou online e o pedido BARATEOU? Devolve a diferença ────────────
    //
    // Acontece de dois jeitos: ele tirou um item, ou somou um e a quantidade
    // passou a caber na faixa de atacado — nesse segundo o cliente ADICIONA e
    // o pedido fica mais barato, e a loja passa a dever.
    //
    // O aviso vai junto com o valor certo: dizer "mudei seu pedido" sem falar
    // do dinheiro é o que gera a ligação de cobrança meia hora depois.
    let recado = ''
    const aMenos = Number(alt.total_antes) - Number(alt.total_depois)
    const pagoOnline = ped?.mp_payment_status === 'approved' || ped?.pix_status === 'pago'
    if (data === 'aceita' && aMenos > 0.009 && pagoOnline) {
      try {
        const { data: est } = await supabase.functions.invoke('refund-pix', {
          body: {
            order_id: alt.pedido_id,
            valor: Number(aMenos.toFixed(2)),
            manter_pedido: true,        // é alteração, não cancelamento
          },
        })
        if (est?.ok) {
          recado = `\n\nComo ficou mais barato, devolvi *R$ ${Number(est.valor ?? aMenos).toFixed(2).replace('.', ',')}* no seu PIX. 💸`
        } else {
          // Falhou: a loja PRECISA saber na hora, senão acha que voltou e o
          // cliente cobra depois.
          alert(`A mudança foi aplicada, mas o estorno de R$ ${aMenos.toFixed(2).replace('.', ',')} NÃO saiu:\n\n`
            + `${est?.erro ?? 'erro no Mercado Pago'}\n\nDevolva pelo app do Mercado Pago.`)
        }
      } catch {
        alert(`A mudança foi aplicada, mas não consegui pedir o estorno de R$ ${aMenos.toFixed(2).replace('.', ',')}. Devolva pelo app do Mercado Pago.`)
      }
    }

    if (tel.length >= 10 && data === 'aceita') {
      avisarNoZap(tel, `Prontinho! Mudei seu pedido #${ped?.numero_pedido ?? ''} aqui. 👍\n\n`
        + `Novo total: *R$ ${Number(alt.total_depois).toFixed(2).replace('.', ',')}*` + recado)
    } else if (data === 'recusada') {
      // ── Ele pagou a diferença e a loja recusou: devolve TUDO daquele PIX ──
      //
      // A diferença é um pagamento SEPARADO (o pedido original continua pago
      // como sempre), então aqui é estorno total daquele pagamento — não
      // encosta no dinheiro do pedido.
      let recadoRec = ''
      if (Number(alt.valor_a_pagar) > 0 && alt.mp_payment_id) {
        try {
          const { data: est } = await supabase.functions.invoke('refund-pix', {
            body: { pagamento_id: alt.mp_payment_id, empresa_id: alt.empresa_id },
          })
          recadoRec = est?.ok
            ? `\n\nJá devolvi os *R$ ${Number(alt.valor_a_pagar).toFixed(2).replace('.', ',')}* que você pagou a mais. 💸`
            : ''
          if (!est?.ok) {
            alert(`A recusa foi registrada, mas o estorno de R$ ${Number(alt.valor_a_pagar).toFixed(2).replace('.', ',')} NÃO saiu:\n\n`
              + `${est?.erro ?? 'erro no Mercado Pago'}\n\nDevolva pelo app do Mercado Pago.`)
          }
        } catch {
          alert(`A recusa foi registrada, mas não consegui pedir o estorno de R$ ${Number(alt.valor_a_pagar).toFixed(2).replace('.', ',')}. Devolva pelo app do Mercado Pago.`)
        }
      }
      if (tel.length >= 10) {
        avisarNoZap(tel, `Oi! Não deu pra mudar o pedido #${ped?.numero_pedido ?? ''}. 😕\n\n`
          + (motivo ? `${motivo}.\n\n` : '')
          + 'Ele segue como estava e já está a caminho.' + recadoRec)
      }
    }
  }

  // Mensagem avulsa pro cliente, pelo WhatsApp da loja. Sem assumir a conversa:
  // é aviso automático, não atendimento — assumir calaria o robô à toa.
  async function avisarNoZap(telefone, texto) {
    try {
      await supabase.functions.invoke('whatsapp-connect', {
        body: { action: 'send_message', phone: telefone, text: texto },
      })
    } catch { /* o aviso é bônus: a decisão já está gravada */ }
  }

  // ── Procurar conversa pelo número do cliente ────────────────────────────
  //
  // A caixa só carrega o dia de hoje (ver acima), então filtrar o que já está
  // na tela acharia pouca coisa: o cliente que ligou ontem simplesmente não
  // existe ali. Aqui a busca vai no banco, sem trava de data e sem a regra do
  // "a loja falou nesta conversa" — quem digita um número quer ACHAR aquele
  // número, mesmo que ninguém tenha respondido ainda.
  //
  // Dígitos procuram no telefone; letras, no nome do cliente.
  useEffect(() => {
    const termo = buscaChat.trim()
    if (!empresa || termo.length < 3) { setChatMsgsBusca([]); setBuscandoChat(false); return }
    let ativo = true
    setBuscandoChat(true)
    // Espera o dedo parar de digitar: uma consulta por tecla derruba o banco à
    // toa e a lista pisca a cada letra.
    const id = setTimeout(async () => {
      const dig = termo.replace(/\D/g, '')
      let q = supabase.from('mensagens_chat').select('*').eq('empresa_id', empresa.id)
      q = dig.length >= 3
        ? q.like('cliente_ref', `%${dig}%`)
        : q.ilike('cliente_nome', `%${termo}%`)
      const { data } = await q.order('created_at', { ascending: false }).limit(600)
      if (!ativo) return
      setChatMsgsBusca(data ?? [])
      setBuscandoChat(false)
    }, 350)
    return () => { ativo = false; clearTimeout(id) }
  }, [buscaChat, empresa])

  // Abre no gestor a conversa do número que pediu atendente. O casamento é
  // pelos 8 últimos dígitos porque o WhatsApp entrega o mesmo número com e sem
  // o 9 do celular — comparar inteiro não acha a conversa que existe.
  function abrirConversaDoChamado(phone) {
    const chave = String(phone || '').replace(/\D/g, '').slice(-8)
    const t = chatThreads.find(x => String(x.cliente_ref || '').replace(/\D/g, '').endsWith(chave))
    if (t) { abrirThread(t); return }
    // Sem conversa espelhada ainda: abre uma nova pra este número.
    setChatAberto(`whatsapp|${String(phone || '').replace(/\D/g, '')}`)
  }

  // Produto escolhido na busca: vira texto pronto na caixa de resposta, com
  // nome e preço EXATOS do cadastro. O atendente revisa e manda — e é esse nome
  // que o robô lê depois pra reconhecer o produto certo (ele passou a olhar
  // também o que a pessoa da loja escreveu).
  // Produto de complemento (quentinha, açaí) clicado na busca da conversa:
  // abre o mesmo seletor da tela de Vender. Antes ele caía direto na sacola
  // como "Quentinha" pelada — a cozinha recebia o pedido sem saber o que ia
  // dentro, e quem atendia tinha que escrever tudo na observação.
  async function escolherProdutoNoChat(p) {
    if (!empresa?.id) return
    try {
      const { produtos, compMap } = await carregarCatalogoCompleto(empresa.id)
      const grupos = compMap[p.id]
      if (grupos?.length) {
        // O catálogo tem faixa de preço e promoção; a busca do chat só devolve
        // id/nome/preço. Pega o produto cheio pra montar com o preço certo.
        const cheio = (produtos ?? []).find(x => String(x.id) === String(p.id))
        setSacolaLateral(true)
        setProdutoCompChat({ ...(cheio ?? { ...p, preco_venda: p.preco }), grupos })
        return
      }
    } catch (e) {
      // Catálogo fora do ar: segue pelo caminho simples, senão a venda morre.
      // Mas deixa rastro — calado, um erro aqui vira "o sabor não aparece" e
      // ninguém descobre por quê (foi assim com o Geladinn da CDBom).
      console.error('[chat] complementos do produto falharam:', e)
    }
    addSimplesNaSacolaChat(p)
  }

  // Monta a linha com o que foi escolhido no seletor. Mesma escolha soma; no
  // atacado (modo_quantidade) a quantidade é a soma dos sabores.
  function adicionarComComplementosNoChat(prod, selecoes, precoUnit, qtdItem, adicionalUnit = 0) {
    const sig = `${prod.id}::${selecoes.map(s => `${s.opcaoId}x${s.qtd ?? 1}`).sort().join(',')}`
    const atacado = selecoes.some(s => s.absoluto)
    const complementos = selecoes.map(s => ({
      nome: s.nome, qtd: s.qtd ?? 1, grupo: s.grupo, preco: s.preco, absoluto: !!s.absoluto,
    }))
    // `precoUnit` é o que o seletor mostrou; a partir daí a linha recalcula
    // sozinha quando a quantidade muda.
    const montarLinha = (qtd) => {
      const item = {
        sig, produto_id: prod.id, nome: prod.nome, qtd,
        precoBase: Number(prod.preco_venda ?? prod.preco) || 0,
        faixas_preco: prod.faixas_preco ?? [],
        preco_promocional: prod.preco_promocional ?? null,
        adicionalUnit: Number(adicionalUnit) || 0,
        complementos,
      }
      return { ...item, preco: precoSacola(item, qtd) || Number(precoUnit) || 0 }
    }
    const idxEdit = editandoSacola
    setSacolaChat(prev => {
      // Corrigindo uma linha que já existe: troca no LUGAR, sem virar item
      // novo. Fora do atacado a quantidade que já estava lá é mantida — quem
      // só errou o sabor não pode perder as 10 unidades já combinadas.
      if (idxEdit != null && prev[idxEdit]) {
        const copia = [...prev]
        copia[idxEdit] = { ...montarLinha(atacado ? Number(qtdItem || 1) : (Number(prev[idxEdit].qtd) || 1)), obs: prev[idxEdit].obs }
        return copia
      }
      const i = prev.findIndex(x => x.sig === sig)
      if (i >= 0 && !atacado) {
        const copia = [...prev]
        const qtd = copia[i].qtd + 1
        copia[i] = { ...copia[i], qtd, preco: precoSacola(copia[i], qtd) }
        return copia
      }
      return [...prev, montarLinha(atacado ? Number(qtdItem || 1) : 1)]
    })
    setEditandoSacola(null)
    setProdutoCompChat(null)
  }

  // Trocar o sabor de um item que JÁ está na sacola. Reabre o mesmo seletor com
  // o que estava marcado; confirmar substitui a linha em vez de criar outra.
  async function editarItemDaSacola(idx) {
    const it = sacolaChat[idx]
    if (!it?.produto_id || !empresa?.id) return
    try {
      const { produtos, compMap } = await carregarCatalogoCompleto(empresa.id)
      const grupos = compMap[it.produto_id]
      if (!grupos?.length) return
      const cheio = (produtos ?? []).find(x => String(x.id) === String(it.produto_id))
      setSacolaLateral(true)
      setEditandoSacola(idx)
      setProdutoCompChat({
        ...(cheio ?? { id: it.produto_id, nome: it.nome, preco_venda: it.precoBase }),
        grupos,
        iniciais: it.complementos ?? [],
      })
    } catch (e) {
      console.error('[chat] não deu pra reabrir os complementos:', e)
    }
  }

  // Fechar o seletor sem confirmar: a linha em edição fica como estava.
  function fecharSeletorDoChat() {
    setProdutoCompChat(null)
    setEditandoSacola(null)
  }

  function addSimplesNaSacolaChat(p) {
    setSacolaLateral(true)
    setSacolaChat(prev => {
      // `!x.sig`: a linha montada com complementos é outra coisa, mesmo sendo o
      // mesmo produto — somar nela apagaria o que o cliente escolheu.
      const i = prev.findIndex(x => x.produto_id === p.id && !x.sig)
      if (i >= 0) {
        const copia = [...prev]
        const qtd = copia[i].qtd + 1
        copia[i] = { ...copia[i], qtd, preco: precoSacola(copia[i], qtd) }
        return copia
      }
      // Guarda o preço cheio e as faixas junto: é o que deixa a linha
      // recalcular sozinha quando a quantidade muda.
      const item = {
        produto_id: p.id, nome: p.nome, qtd: 1,
        precoBase: Number(p.preco) || 0,
        faixas_preco: p.faixas_preco ?? [],
        preco_promocional: p.preco_promocional ?? null,
      }
      return [...prev, { ...item, preco: precoSacola(item, 1) }]
    })
  }

  // Uma função só pros dois jeitos de mudar a quantidade: os botões +/− e o
  // campo onde se digita. Quem some é a linha que chegou a zero.
  function ajustarQtdSacola(idx, calcular) {
    setSacolaChat(prev => prev
      .map((it, i) => {
        if (i !== idx) return it
        const qtd = Math.max(0, Math.floor(Number(calcular(Number(it.qtd) || 0)) || 0))
        return { ...it, qtd, preco: precoSacola(it, qtd) }
      })
      .filter(it => it.qtd > 0))
  }
  const mudarQtdSacola   = (idx, delta) => ajustarQtdSacola(idx, q => q + delta)
  const definirQtdSacola = (idx, n)     => ajustarQtdSacola(idx, () => n)
  const mudarObsSacola   = (idx, texto) => setSacolaChat(prev => prev.map((it, i) => (i === idx ? { ...it, obs: texto } : it)))

  /**
   * Fecha o pedido pela própria conversa — sem passar pela tela de Vender.
   *
   * É o outro fim da sacola: em vez de devolver pro robô pedir endereço e
   * pagamento, quem está atendendo já tem essas duas coisas na conversa e
   * lança o pedido. Ele entra igual ao da tela de Vender (origem balcão, já
   * confirmado), então imprime, aparece pro entregador e conta no caixa do
   * mesmo jeito — o que muda é que ninguém digitou o pedido duas vezes.
   */
  // Clicou em "Usar como endereço do cliente" na bolha da localização: lê o
  // endereço no mapa e joga direto nos campos de fechar o pedido, ao lado. O
  // ponto fica guardado pra ir junto no pedido e virar o pino do cadastro na
  // hora de finalizar — quem atende não digita nada que o cliente já mandou.
  async function usarLocalizacaoNoPedido({ lat, lng }) {
    setChatAviso({ ok: true, txt: 'Lendo o endereço no mapa…' })
    const a = await reverseGeocode(lat, lng)
    setPinChat({ lat, lng, endereco: a ?? {}, versao: Date.now() })
    setChatAviso(a?.rua
      ? { ok: true, txt: '📍 Endereço preenchido ao lado — confira o número da casa.' }
      : { ok: false, txt: 'O mapa não soube dizer a rua deste ponto. Escreva à mão — o ponto continua valendo.' })
  }

  async function finalizarPedidoDoChat(d) {
    if (!sacolaChat.length || !chatAberto || !empresa?.id) return
    const sep = chatAberto.indexOf('|')
    const canal = chatAberto.slice(0, sep)
    const cliente_ref = chatAberto.slice(sep + 1)
    const tel = String(cliente_ref).replace(/\D/g, '')
    setSalvandoPedidoChat(true)
    setChatAviso(null)

    const thread = chatMsgs.find(m => `${m.canal}|${m.cliente_ref}` === chatAberto)
    const nomeCliente = (d.nome || thread?.cliente_nome || '').trim() || 'Cliente do WhatsApp'

    // Cadastra/atualiza o cliente com o endereço — é o que faz o PRÓXIMO pedido
    // dele vir preenchido, aqui e na Loja Online.
    //
    // Quando o cliente JÁ existe, manda o telefone do jeito que está no
    // cadastro: o upsert casa por número exato, e o WhatsApp entrega com o 55
    // que o cadastro não tem. Mandar o do WhatsApp criava um segundo cadastro
    // pra mesma pessoa — e o endereço ia parar no cliente errado.
    let clienteId = d.cadastro?.id ?? null
    const telParaCadastro = d.cadastro?.telefone || tel
    if (tel.length >= 10) {
      try {
        const { data: cid } = await supabase.rpc('upsert_cliente_loja', {
          p_empresa_id: empresa.id, p_nome: nomeCliente, p_telefone: telParaCadastro,
          p_email: '', p_cep: d.cep?.trim() ?? '', p_endereco: d.rua?.trim() ?? '',
          p_numero: d.numero?.trim() ?? '', p_complemento: d.complemento?.trim() ?? '',
          p_bairro: d.bairro?.trim() ?? '', p_cidade: d.cidade?.trim() ?? '', p_estado: '',
        })
        if (cid) clienteId = cid
      } catch { /* cadastro falhou: o pedido não pode morrer por isso */ }
    }

    // Ponto que o cliente mandou na conversa vira o pino do cadastro. É aqui e
    // não no clique porque só agora o endereço está conferido: o número da casa
    // quem põe é quem atende. Sem isto o próximo pedido dele voltava sem pino.
    if (d.pinoDoChat && d.pino && clienteId) {
      try {
        await supabase.from('clientes').update({
          endereco_lat: d.pino.lat,
          endereco_lng: d.pino.lng,
          endereco_pin_manual: true,
          endereco_pin_origem: 'cliente',
          endereco_pin_ref: chaveEnderecoJS({ rua: d.rua, numero: d.numero, cidade: d.cidade }),
          endereco_pin_em: new Date().toISOString(),
        }).eq('id', clienteId)
      } catch { /* o pino é bônus: o pedido já está fechado */ }
    }

    const trocoPara = d.troco
      ? (Math.round(parseFloat(String(d.troco).replace(',', '.')) * 100) / 100) || null
      : null
    const payload = {
      empresa_id: empresa.id,
      cliente_id: clienteId,
      cliente_nome: nomeCliente,
      cliente_telefone: tel || '—',
      tipo_entrega: d.tipo,
      // Pedido montado numa conversa de WhatsApp é pedido do WhatsApp, não do
      // balcão (a CDBom via o pedido da María de Fátima como "Balcão", 14/09).
      // Conversa que começou na Loja Online e seguiu no WhatsApp também conta:
      // o robô falou nela.
      origem: (canal === 'whatsapp'
        || chatMsgs.some(m => `${m.canal}|${m.cliente_ref}` === chatAberto && m.bot)) ? 'whatsapp' : 'balcao',
      status: 'confirmado',      // quem atendeu já aceitou — não tem o que confirmar
      itens: sacolaChat.map(i => ({
        produto_id: i.produto_id ?? null, nome: i.nome, quantidade: i.qtd,
        preco_unitario: Number(i.preco), subtotal: Number(i.preco) * Number(i.qtd),
        // O que foi montado vai junto: é o que a cozinha lê no cupom.
        complementos: comNota(i),
      })),
      subtotal: d.subtotal,
      taxa_entrega: d.tipo === 'entrega' ? d.taxa : 0,
      acrescimo: d.acrescimo || 0,
      total: d.total,
      forma_pagamento: d.partes ? 'dividido' : d.pagamento,
      troco_para: trocoPara,
      // Dividido: o troco mora na parte do dinheiro (é o que o entregador lê).
      pagamentos: d.partes
        ? d.partes.map(p => (p.forma === 'dinheiro' && trocoPara ? { ...p, troco_para: trocoPara } : p))
        : null,
      // De onde este pedido veio fica escrito: daqui a uma semana ninguém lembra
      // que este foi montado na conversa, e o balcão vira uma caixa-preta.
      observacoes: [d.obs?.trim(), 'Montado na conversa do WhatsApp'].filter(Boolean).join(' · '),
    }
    if (d.tipo === 'entrega') {
      payload.endereco_rua = d.rua?.trim() || null
      payload.endereco_numero = d.numero?.trim() || null
      payload.endereco_complemento = d.complemento?.trim() || null
      payload.endereco_bairro = d.bairro?.trim() || null
      payload.endereco_cidade = d.cidade?.trim() || null
      payload.endereco_cep = d.cep?.trim() || null
      // O ponto que o cliente apontou. Sem ele o app do entregador abre o TEXTO
      // do endereço no Google, que larga o pino no meio da rua.
      payload.endereco_lat = d.pino?.lat ?? null
      payload.endereco_lng = d.pino?.lng ?? null
    }

    // O cliente pode ter arrastado o pino DEPOIS que quem atende digitou o
    // endereço. Se o link do mapa já voltou confirmado, quem manda é ele.
    if (d.pinToken && d.tipo === 'entrega') {
      const { data: pin } = await supabase.from('pin_links')
        .select('lat, lng, confirmado_em').eq('token', d.pinToken).maybeSingle()
      if (pin?.confirmado_em && pin.lat != null) {
        payload.endereco_lat = pin.lat
        payload.endereco_lng = pin.lng
      }
    }

    const { data: novo, error } = await supabase.from('pedidos_delivery')
      .insert(payload).select('id, numero_pedido').maybeSingle()
    if (error) {
      setSalvandoPedidoChat(false)
      setChatAviso({ ok: false, txt: `⚠️ Não consegui lançar o pedido: ${error.message}` })
      return
    }

    // Amarra o link do mapa a ESTE pedido. O link do chat nasce antes do pedido
    // existir; sem amarrar, o cliente arrastar o pino depois só arrumava o
    // cadastro dele e o pedido que já estava na rua seguia com o ponto velho.
    if (d.pinToken && novo?.id) {
      await supabase.rpc('amarrar_pin_link_ao_pedido', { p_token: d.pinToken, p_pedido_id: novo.id })
    }

    // O carrinho do robô sai de cena: se ficasse lá, o robô fecharia um segundo
    // pedido com os mesmos itens na próxima mensagem do cliente.
    await supabase.from('whatsapp_carrinho').delete()
      .eq('empresa_id', empresa.id).like('phone', `%${tel.slice(-8)}`)

    // O cliente precisa ver o número do pedido — é por ele que ele cobra depois.
    const linhas = linhasDaSacola(sacolaChat)
    const nomePgto = f => ({ dinheiro: 'dinheiro', pix_entrega: 'PIX', credito: 'cartão de crédito', debito: 'cartão de débito', cartao: 'cartão', pluxee: 'Pluxee', alelo: 'Alelo', vr: 'VR', ticket: 'Ticket' })[f] ?? f
    const labelPgto = d.partes
      ? d.partes.map(p => `${nomePgto(p.forma)} (R$ ${Number(p.valor).toFixed(2).replace('.', ',')})`).join(' + ')
      : nomePgto(d.pagamento)
    const texto =
      `🧾 *Pedido #${novo?.numero_pedido ?? ''} anotado!*\n\n${linhas}\n` +
      (d.tipo === 'entrega' ? `🛵 Taxa de entrega: R$ ${Number(d.taxa).toFixed(2).replace('.', ',')}\n` : '🏪 Retirada na loja\n') +
      (d.acrescimo > 0 ? `💳 Taxa do cartão: R$ ${Number(d.acrescimo).toFixed(2).replace('.', ',')}\n` : '') +
      `💰 *Total: R$ ${Number(d.total).toFixed(2).replace('.', ',')}*\n💳 Pagamento em *${labelPgto}*`

    await supabase.from('mensagens_chat').insert({
      empresa_id: empresa.id, canal, cliente_ref,
      cliente_nome: thread?.cliente_nome ?? null, remetente: 'loja', texto,
    })
    let okZap = false
    if (tel.length >= 10) {
      const { data } = await supabase.functions.invoke('whatsapp-connect', {
        body: { action: 'send_message', phone: tel, text: texto, espelhar_no_chat: false, assumir_conversa: false },
      })
      okZap = !!data?.ok
    }

    // Encerra a sacola do robô desta conversa: o pedido já saiu. Apaga a
    // linha (o admin pode; o vendedor não, e aí vale a marca) e marca pra a
    // sincronização não reencher a sacola com os mesmos itens.
    roboEncerrado.current[chatAberto] = ultimoRobo.current[chatAberto] ?? 'fechado'
    if (tel.length >= 10) {
      supabase.from('whatsapp_carrinho').delete()
        .eq('empresa_id', empresa.id).like('phone', `%${tel.slice(-8)}`)
        .then(() => {}, () => {})
    }
    setSacolaChat([])
    setSalvandoPedidoChat(false)
    setChatAviso({
      ok: true,
      txt: `✓ Pedido #${novo?.numero_pedido ?? ''} lançado no sistema.` +
        (okZap ? ' O cliente já recebeu o número no WhatsApp.' : ' ⚠️ Mas o aviso não saiu no WhatsApp do cliente.'),
    })
    carregarPedidos()
  }

  /**
   * Manda a sacola pro cliente e devolve a conversa pro robô.
   *
   * Três coisas de uma vez, e a ordem importa: o cliente vê a lista com preços,
   * o carrinho do robô passa a ter esses itens (senão ele fecharia um pedido
   * vazio) e a pausa sai, pra ele continuar em endereço e pagamento.
   */
  async function enviarSacolaDoChat() {
    if (!sacolaChat.length || !chatAberto || !empresa?.id) return
    const sep = chatAberto.indexOf('|')
    const canal = chatAberto.slice(0, sep)
    const cliente_ref = chatAberto.slice(sep + 1)
    const tel = String(cliente_ref).replace(/\D/g, '')
    setEnviandoSacola(true)
    setChatAviso(null)

    const total = sacolaChat.reduce((s, i) => s + Number(i.preco) * Number(i.qtd), 0)
    const linhas = linhasDaSacola(sacolaChat)
    const texto = `Montei sua sacola aqui 🛒\n\n${linhas}\n\n*Total dos itens: R$ ${total.toFixed(2).replace('.', ',')}*\n\nÉ só me confirmar o endereço e a forma de pagamento que eu fecho pra você. 😉`

    // 1) O carrinho do robô. Sem isso ele fecharia o pedido sem os itens.
    const { error: errCarrinho } = await supabase.from('whatsapp_carrinho')
      .upsert({
        empresa_id: empresa.id, phone: tel,
        items: sacolaChat.map(i => ({
          produto_id: i.produto_id, nome: i.nome, qtd: i.qtd, preco: Number(i.preco),
          // Mesmo formato do `atualizar_carrinho` do robô: sem isto ele fecharia
          // a quentinha sem saber o que ia dentro.
          complementos: comNota(i).map(c => ({ nome: c.nome, qtd: c.qtd ?? 1 })),
        })),
        updated_at: new Date().toISOString(),
      }, { onConflict: 'empresa_id,phone' })

    // 2) A mensagem pro cliente (chat do gestor + WhatsApp).
    const thread = chatMsgs.find(m => `${m.canal}|${m.cliente_ref}` === chatAberto)
    await supabase.from('mensagens_chat').insert({
      empresa_id: empresa.id, canal, cliente_ref,
      cliente_nome: thread?.cliente_nome ?? null, remetente: 'loja', texto,
    })
    let okZap = false
    if (tel.length >= 10) {
      // Mandar a sacola NÃO devolve a conversa (era o que este botão fazia, e
      // eram duas coisas num clique só). Quem está atendendo pode querer mandar
      // a lista e continuar falando — combinar a troca de um item, avisar que
      // acabou um sabor. Devolver pro robô virou decisão à parte, no botão que
      // já existe pra isso, na barra roxa.
      //
      // assumir_conversa também fica FALSE: a conversa já é de quem está aqui,
      // e pausar de novo só reiniciaria o relógio das 12h sem motivo.
      const { data } = await supabase.functions.invoke('whatsapp-connect', {
        body: { action: 'send_message', phone: tel, text: texto, espelhar_no_chat: false, assumir_conversa: false },
      })
      okZap = !!data?.ok
    }

    setSacolaChat([])
    setEnviandoSacola(false)
    setChatAviso(errCarrinho
      ? { ok: false, txt: '⚠️ A lista foi enviada, mas não consegui gravar o carrinho: ' + errCarrinho.message }
      : { ok: true, txt: okZap
          ? '✓ Sacola enviada. Você continua na conversa — devolva pro robô quando quiser.'
          : `⚠️ Sacola gravada aqui, mas não saiu no WhatsApp. ${r.erro ?? ''}`.trim() })
  }

  // Manda um texto solto pro cliente: grava no chat do gestor e sai no WhatsApp.
  async function mandarTextoNoChat(texto) {
    if (!chatAberto || !empresa?.id) return { ok: false }
    const sep = chatAberto.indexOf('|')
    const canal = chatAberto.slice(0, sep)
    const cliente_ref = chatAberto.slice(sep + 1)
    const tel = String(cliente_ref).replace(/\D/g, '')
    const thread = chatMsgs.find(m => `${m.canal}|${m.cliente_ref}` === chatAberto)
    await supabase.from('mensagens_chat').insert({
      empresa_id: empresa.id, canal, cliente_ref,
      cliente_nome: thread?.cliente_nome ?? null, remetente: 'loja', texto,
    })
    if (tel.length < 10) return { ok: false, semZap: true, erro: 'Esta conversa não tem um número de WhatsApp.' }
    const { data, error, sessaoExpirada } = await invocarEdge('whatsapp-connect', {
      action: 'send_message', phone: tel, text: texto, espelhar_no_chat: false, assumir_conversa: false,
    })
    // O porquê SEMPRE volta junto: "não enviou" sem motivo faz quem está no
    // balcão tentar de novo pra sempre — e a causa costuma ser login vencido
    // (tela aberta desde de manhã) ou a janela de 24h da Meta.
    if (sessaoExpirada) return { ok: false, erro: 'Sua sessão expirou. Atualize a página (F5) e mande de novo.' }
    if (error) return { ok: false, erro: 'Não consegui falar com o servidor agora.' }
    return { ok: !!data?.ok, erro: data?.erro ?? null }
  }

  // "Quais sabores tem?" — a pergunta de sempre. Em vez de quem atende digitar
  // 16 nomes na mão (e esquecer três), o seletor de complementos manda a lista
  // pronta na conversa, só com o que está disponível e com o acréscimo de cada.
  async function enviarListaDeSabores(grupo, nomeProduto) {
    if (!grupo || !chatAberto || !empresa?.id) return
    const disp = (grupo.opcoes ?? []).filter(o => o.disponivel !== false)
    if (!disp.length) {
      setChatAviso({ ok: false, txt: '⚠️ Esta lista está sem nenhum sabor disponível.' })
      return
    }
    setEnviandoLista(true)
    setChatAviso(null)
    const linhas = disp.map(o => {
      const extra = Number(o.preco_adicional) > 0
        ? ` (+R$ ${Number(o.preco_adicional).toFixed(2).replace('.', ',')})`
        : ''
      return `• ${o.nome}${extra}`
    }).join('\n')
    const nomeBase = nomeProduto || produtoCompChat?.nome
    const nomeProd = nomeBase ? `*${nomeBase}*\n` : ''
    const texto = `${nomeProd}${grupo.nome}:\n\n${linhas}\n\nÉ só me dizer qual você quer 😉`
    const r = await mandarTextoNoChat(texto)
    setEnviandoLista(false)
    setChatAviso(r.ok
      ? { ok: true, txt: '✓ Lista de sabores enviada.' }
      : { ok: false, txt: `⚠️ A lista ficou aqui no chat, mas não saiu no WhatsApp. ${r.erro ?? ''}`.trim() })
  }

  /**
   * Manda a categoria INTEIRA na conversa — "o que vocês têm de picolé?" sem o
   * atendente digitar produto por produto. Vai com preço e com o degrau do
   * atacado, que é o que faz o cliente levar mais.
   *
   * O WhatsApp corta mensagem em 4096 caracteres: categoria grande vai até onde
   * cabe e o resto vira convite pra ele dizer o que procura, em vez de sumir.
   */
  async function enviarListaDaCategoria(categoria, produtos) {
    if (!chatAberto || !empresa?.id) return
    const lista = (produtos ?? []).filter(p => Number(p.preco) > 0 || p.nome)
    if (!lista.length) {
      setChatAviso({ ok: false, txt: '⚠️ Esta categoria está sem produto disponível.' })
      return
    }
    setEnviandoLista(true)
    setChatAviso(null)

    const linhaDe = p => {
      const preco = Number(p.preco) > 0
        ? ` — R$ ${Number(p.preco).toFixed(2).replace('.', ',')}`
        : ' — sob consulta'
      const f = menorFaixa(p.faixas_preco)
      const atacado = f ? ` (${f.qtd_min}+ por R$ ${Number(f.preco).toFixed(2).replace('.', ',')})` : ''
      return `• ${p.nome}${preco}${atacado}`
    }

    const TETO = 3800   // sobra folga pro cabeçalho e pro rodapé
    const linhas = []
    let tamanho = 0
    let sobraram = 0
    for (const p of lista) {
      const l = linhaDe(p)
      if (tamanho + l.length + 1 > TETO) { sobraram++; continue }
      linhas.push(l)
      tamanho += l.length + 1
    }

    const rodape = sobraram
      ? `\n\n…e mais ${sobraram} ${sobraram === 1 ? 'opção' : 'opções'}. Me diga o que você procura que eu confiro 😉`
      : '\n\nÉ só me dizer o que você quer 😉'
    const r = await mandarTextoNoChat(`*${categoria}*\n\n${linhas.join('\n')}${rodape}`)
    setEnviandoLista(false)
    setChatAviso(r.ok
      ? { ok: true, txt: `✓ ${linhas.length} ${linhas.length === 1 ? 'item enviado' : 'itens enviados'} de ${categoria}.` }
      : { ok: false, txt: `⚠️ A lista ficou aqui no chat, mas não saiu no WhatsApp. ${r.erro ?? ''}`.trim() })
  }

  // Devolve a conversa pro robô sem sair dela: tira a pausa automática e ele
  // volta a responder aquele número, já tendo lido o que a pessoa escreveu.
  // "Pausar robô" na conversa: pausa sem prazo (igual à do Portal → Conversas).
  // Só volta quando alguém apertar "Devolver pro robô".
  async function pausarConversaRobo() {
    const sep = chatAberto?.indexOf('|') ?? -1
    let tel = sep >= 0 ? String(chatAberto.slice(sep + 1)).replace(/\D/g, '') : ''
    if (tel.length < 10 || !empresa?.id) return
    if (!tel.startsWith('55')) tel = `55${tel}`
    const { error } = await supabase.from('whatsapp_bot_pausado').upsert({
      empresa_id: empresa.id, phone: tel, pausado_em: new Date().toISOString(),
      expira_em: null, motivo: 'pausado no gestor',
    }, { onConflict: 'empresa_id,phone' })
    if (error) {
      setChatAviso({ ok: false, txt: 'Não consegui pausar o robô: ' + error.message })
      return
    }
    setBotPausado(true)
    setChatAviso({ ok: true, txt: '⏸️ Robô pausado nesta conversa — ele não responde até você devolver.' })
  }

  async function devolverConversaAoRobo() {
    const sep = chatAberto?.indexOf('|') ?? -1
    const tel = sep >= 0 ? String(chatAberto.slice(sep + 1)).replace(/\D/g, '') : ''
    if (!tel || !empresa?.id) return
    // Dentro da conversa, devolver tira QUALQUER pausa — inclusive a do botão
    // "Pausar robô" daqui mesmo, que não tem prazo.
    await supabase.from('whatsapp_bot_pausado')
      .delete().eq('empresa_id', empresa.id)
      .like('phone', `%${tel.slice(-8)}`)
    setBotPausado(false)
    setChatAviso({ ok: true, txt: '🤖 Robô de volta nesta conversa — ele continua de onde você parou.' })
    // Se o cliente escreveu enquanto o robô estava pausado, ele responde agora
    // em vez de esperar a próxima mensagem (robo-retomar).
    const { data } = await supabase.functions.invoke('robo-retomar', { body: { phone: tel, incluir_manual: true } })
    if (data?.respondeu) {
      setChatAviso({ ok: true, txt: '🤖 Robô de volta — já respondendo o que o cliente mandou.' })
    }
  }

  // Marca como lidas as mensagens do cliente ao abrir a conversa, e envia resposta
  async function abrirThread(t) {
    setChatAberto(t.key)
    // A sacola é daquela conversa: não segue pra próxima, mas volta se quem
    // atende tinha saído do painel no meio da montagem.
    setSacolaChat(sacolaGuardada(t.key))
    setSacolaLateral(false)
    const tel = String(t.cliente_ref || '').replace(/\D/g, '')
    setBotPausado(false)
    if (tel.length >= 8 && empresa?.id) {
      // Casa pelos 8 últimos dígitos: o mesmo número aparece com e sem o 9.
      const { data } = await supabase.from('whatsapp_bot_pausado')
        .select('phone, expira_em').eq('empresa_id', empresa.id)
        .like('phone', `%${tel.slice(-8)}`).limit(5)
      const agora = Date.now()
      setBotPausado((data ?? []).some(l => !l.expira_em || new Date(l.expira_em).getTime() > agora))
    }
    const naoLidas = t.msgs.filter(m => m.remetente === 'cliente' && !m.lida).map(m => m.id)
    if (naoLidas.length) {
      setChatMsgs(prev => prev.map(m => naoLidas.includes(m.id) ? { ...m, lida: true } : m))
      // A conversa aberta pode ter vindo da busca (dia anterior): sem isto o
      // contador dela ficava vermelho na lista mesmo depois de lida.
      setChatMsgsBusca(prev => prev.map(m => naoLidas.includes(m.id) ? { ...m, lida: true } : m))
      await supabase.from('mensagens_chat').update({ lida: true }).in('id', naoLidas)
    }
  }
  async function enviarChat() { return enviarChatTexto(chatTexto) }

  // Nome do cliente descoberto (ou acabado de cadastrar) dentro da conversa.
  // Entra na tela na hora — cabeçalho e lista — e, quando é cadastro novo,
  // gruda nas mensagens daquela conversa: sem isso a caixa voltava a mostrar o
  // número cru na próxima carga, e o trabalho de cadastrar parecia perdido.
  async function nomearClienteDaConversa(nome, persistir) {
    const ref = String(chatAberto ?? '').split('|').slice(1).join('|')
    if (!nome || !ref) return
    const marcar = m => (m.cliente_ref === ref ? { ...m, cliente_nome: nome } : m)
    setChatMsgs(prev => prev.map(marcar))
    setChatMsgsBusca(prev => prev.map(marcar))
    if (persistir && empresa?.id) {
      await supabase.from('mensagens_chat').update({ cliente_nome: nome })
        .eq('empresa_id', empresa.id).eq('cliente_ref', ref)
    }
  }

  // Pede o pininho do WhatsApp (mig 0238). É o caminho mais curto de todos: o
  // cliente toca no clipe → Localização, e o ponto exato chega sozinho — sem
  // link, sem digitar endereço, sem o buscador de mapa chutar nada.
  async function pedirLocalizacaoNoChat() {
    await enviarChatTexto('Me manda sua localização? 📍')
  }

  // Localização que o cliente mandou → vira o endereço + o ponto dele.
  const [produtoCompChat, setProdutoCompChat] = useState(null) // quentinha/açaí sendo montado na conversa
  // Linha da sacola que está sendo CORRIGIDA (null = item novo). O cliente troca
  // de ideia no meio da conversa; sem isto o jeito de mudar o sabor era apagar a
  // linha e montar tudo de novo.
  const [editandoSacola, setEditandoSacola] = useState(null)
  // Aba da coluna da sacola: montar os itens x fechar o pedido.
  const [abaSacola, setAbaSacola] = useState('itens')
  const [pinChat, setPinChat] = useState(null) // { lat, lng, endereco, versao } — a localização do chat virando endereço

  // ── A SACOLA QUE O ROBÔ ESTÁ MONTANDO, AO VIVO ────────────────────────────
  // O robô guarda o pedido em whatsapp_carrinho enquanto conversa. Aqui ele
  // aparece na sacola do gestor (itens) e no "Fechar" (endereço, pino, entrega)
  // conforme o robô vai preenchendo. Se o robô travar, quem assume encontra
  // tudo pronto e só finaliza (pedido da loja, 14/09/2026).
  //
  // Quem atende manda: se a sacola na tela já foi mexida à mão (diferente da
  // última versão que veio do robô), o robô não passa por cima.
  const [enderecoRobo, setEnderecoRobo] = useState(null) // { rua, numero, bairro, cidade, lat, lng, tipo, versao }
  // Pedido finalizado aqui encerra a sacola do robô daquela conversa. Sem isto
  // a sacola esvaziava, a sincronização via "vazia" e enchia de novo com os
  // itens do robô — e saiu um pedido em dobro (#1112 e #1113 da CDBom,
  // 14/09/2026, 4 s de diferença). Só volta se o robô mexer de novo (pedido novo).
  const ultimoRobo = useRef({})       // conversa → updated_at visto por último
  const roboEncerrado = useRef({})    // conversa → updated_at no momento em que o pedido foi fechado
  const sacolaChatRef = useRef([])
  useEffect(() => { sacolaChatRef.current = sacolaChat }, [sacolaChat])
  useEffect(() => {
    setEnderecoRobo(null)
    if (!chatAberto || !empresa?.id) return
    const tel = String(chatAberto.slice(chatAberto.indexOf('|') + 1)).replace(/\D/g, '')
    if (tel.length < 10) return
    let vivo = true
    const estado = { atualizado: null, chaveRobo: null, enderecoJson: null }
    const chaveDe = itens => JSON.stringify((itens ?? []).map(i => [
      String(i.produto_id ?? i.nome), Number(i.qtd) || 0,
      (i.complementos ?? []).map(c => String(c.nome ?? '').trim().toLowerCase()).sort().join('|'),
    ]))

    async function puxar() {
      const { data } = await supabase.from('whatsapp_carrinho')
        .select('items, updated_at, tipo_entrega, endereco_rua, endereco_numero, endereco_bairro, endereco_cidade, endereco_lat, endereco_lng')
        .eq('empresa_id', empresa.id).like('phone', `%${tel.slice(-8)}`)
        .order('updated_at', { ascending: false }).limit(1).maybeSingle()
      if (!vivo || !data) return
      ultimoRobo.current[chatAberto] = data.updated_at
      const encerrado = roboEncerrado.current[chatAberto]
      if (encerrado) {
        // Fechado antes de ver qualquer versão: a de agora é a do pedido que já saiu.
        if (encerrado === 'fechado') { roboEncerrado.current[chatAberto] = data.updated_at; return }
        if (encerrado === data.updated_at) return
        delete roboEncerrado.current[chatAberto]   // o robô mexeu depois: pedido novo
      }
      if (data.updated_at === estado.atualizado) return
      estado.atualizado = data.updated_at

      const end = {
        rua: data.endereco_rua, numero: data.endereco_numero, bairro: data.endereco_bairro,
        cidade: data.endereco_cidade, lat: data.endereco_lat, lng: data.endereco_lng,
        tipo: data.tipo_entrega,
      }
      const endJson = JSON.stringify(end)
      if ((end.rua || end.lat != null || end.tipo) && endJson !== estado.enderecoJson) {
        estado.enderecoJson = endJson
        setEnderecoRobo({ ...end, versao: Date.now() })
      }

      const itensRobo = (Array.isArray(data.items) ? data.items : []).filter(i => Number(i?.qtd) > 0)
      if (!itensRobo.length) return
      const chaveRobo = chaveDe(itensRobo)
      const chaveTela = chaveDe(sacolaChatRef.current)
      if (chaveTela === chaveRobo) { estado.chaveRobo = chaveRobo; return }
      const intocada = sacolaChatRef.current.length === 0 || chaveTela === estado.chaveRobo
      if (!intocada) return

      // Preço cheio e faixas do catálogo: é o que deixa a linha recalcular se
      // quem atende mudar a quantidade depois.
      let catalogo = []
      try { catalogo = (await carregarCatalogoCompleto(empresa.id)).produtos ?? [] } catch { /* segue sem */ }
      if (!vivo) return
      const linhas = itensRobo.map(i => {
        const p = catalogo.find(x => String(x.id) === String(i.produto_id))
        const complementos = (i.complementos ?? []).map(c => ({ nome: c.nome, qtd: c.qtd ?? 1 }))
        return {
          sig: `${i.produto_id}::robo::${complementos.map(c => c.nome).sort().join(',')}`,
          produto_id: i.produto_id ?? null, nome: i.nome, qtd: Number(i.qtd) || 1,
          precoBase: Number(p?.preco_venda ?? i.preco) || 0,
          faixas_preco: p?.faixas_preco ?? [],
          preco_promocional: p?.preco_promocional ?? null,
          adicionalUnit: 0,
          complementos,
          preco: Number(i.preco) || 0,
        }
      })
      estado.chaveRobo = chaveRobo
      setSacolaChat(linhas)
    }

    puxar()
    const id = setInterval(puxar, 5000)
    return () => { vivo = false; clearInterval(id) }
  }, [chatAberto, empresa?.id])
  // Sobe de 1 quando o cadastro do cliente muda por aqui (a localização virou
  // endereço). O "Fechar o pedido" lê o cadastro uma vez, na abertura — sem
  // este aviso ele continuava mostrando "Falta o endereço da entrega" com o
  // endereço já salvo do lado, e não dava pra fechar o pedido.
  const [cadastroVersao] = useState(0)

  // ── ENDEREÇO ESCRITO NA CONVERSA → "FECHAR O PEDIDO" ─────────────────────
  // O cliente (ou quem atende, repetindo o que ouviu) escreve "Rua Pedra
  // Branca, 747 / Nossa senhora da apresentação" e o formulário do lado ficava
  // vazio (CDBom, 15/09/2026). Agora o endereço mais novo da conversa preenche
  // sozinho, e cada bolha com endereço ganha o botão pra escolher outro.
  // Cidade e CEP saem da mesma busca de ruas do campo, casando pelo bairro.
  const chatAbertoAgora = useRef(chatAberto)
  useEffect(() => { chatAbertoAgora.current = chatAberto }, [chatAberto])
  const enderecoLidoDaConversa = useRef({})   // conversa → id da mensagem já usada

  async function usarEnderecoDaConversa(end, { automatico = false } = {}) {
    const conversa = chatAberto
    const base = { rua: end.rua, numero: end.numero, bairro: end.bairro, cidade: null, cep: null, lat: null, lng: null, tipo: 'entrega' }
    setEnderecoRobo({ ...base, versao: Date.now() })
    setChatAviso({ ok: true, txt: automatico
      ? '📍 Peguei o endereço escrito na conversa e preenchi ao lado — confira.'
      : '📍 Endereço preenchido ao lado — confira.' })
    try {
      const ruas = await buscarRuas(empresa?.estado, empresa?.cidade, end.rua)
      if (chatAbertoAgora.current !== conversa) return
      const nb = normBairro(end.bairro)
      const mesmaRua = ruas.filter(r => normBairro(r.logradouro) === normBairro(end.rua))
      const candidatas = mesmaRua.length ? mesmaRua : ruas
      const achada = nb
        ? candidatas.find(r => { const b = normBairro(r.bairro); return b && (b.includes(nb) || nb.includes(b)) })
        : (candidatas.length === 1 ? candidatas[0] : null)
      if (!achada) return
      setEnderecoRobo({
        ...base,
        // O nome oficial ("Redinha Nova", não "Redinha Nova Extremoz"): é o que
        // casa com a tabela de taxa por bairro.
        bairro: achada.bairro || end.bairro || null,
        cidade: achada.localidade || null,
        cep: achada.cep || null,
        versao: Date.now(),
      })
    } catch { /* sem cidade/CEP: fica o que foi escrito */ }
  }

  // As mensagens da conversa aberta (a caixa do dia). Mesma montagem da lista.
  const msgsDaConversaAberta = chatAberto
    ? (montarThreads(chatMsgs).find(t => t.key === chatAberto)?.msgs ?? [])
    : []
  const ultimaComEndereco = (() => {
    const lojaNorm = normBairro(empresa?.endereco)
    for (let i = msgsDaConversaAberta.length - 1; i >= 0; i--) {
      const m = msgsDaConversaAberta[i]
      if (m.bot || m.lat != null) continue
      const end = enderecoDoTexto(m.texto)
      // O endereço da PRÓPRIA loja ("pode retirar na Rua Santo Antônio, 12")
      // não é endereço de entrega.
      if (end && !(lojaNorm && normBairro(end.rua) === lojaNorm)) return { id: m.id, end }
    }
    return null
  })()
  useEffect(() => {
    if (!chatAberto || !ultimaComEndereco) return
    if (enderecoLidoDaConversa.current[chatAberto] === ultimaComEndereco.id) return
    enderecoLidoDaConversa.current[chatAberto] = ultimaComEndereco.id
    usarEnderecoDaConversa(ultimaComEndereco.end, { automatico: true })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chatAberto, ultimaComEndereco?.id])

  // Manda um texto pela conversa aberta. O "Enviar" usa o que está digitado;
  // outros botões (pedir localização, por exemplo) mandam texto pronto — e
  // todos passam pelo mesmo caminho: grava aqui, manda no WhatsApp, pausa o
  // robô. Duplicar isso é como a loja acaba respondendo em dois lugares.
  async function enviarChatTexto(bruto) {
    const original = String(bruto ?? '').trim()
    if (!original || !chatAberto) return
    const sep = chatAberto.indexOf('|')
    const canal = chatAberto.slice(0, sep)
    const cliente_ref = chatAberto.slice(sep + 1)
    // Link da loja copiado de OUTRA conversa leva o telefone daquele cliente
    // (?t=). Quem abria caía no checkout com o número dele: foi assim que o
    // pedido da Joyce saiu no WhatsApp da Célia (CDBom, 19/09/2026). Aqui o link
    // sai sempre com o número de quem está nesta conversa.
    const txt = linkComTelefoneDaConversa(original, cliente_ref)
    const thread = chatMsgs.find(m => `${m.canal}|${m.cliente_ref}` === chatAberto)
    setEnviandoChat(true)
    setChatAviso(null)
    const { error } = await supabase.from('mensagens_chat').insert({
      empresa_id: empresa.id, canal, cliente_ref,
      cliente_nome: thread?.cliente_nome ?? null, remetente: 'loja', texto: txt,
    })
    if (error) { setEnviandoChat(false); return }
    if (original === chatTexto.trim()) setChatTexto('')

    // A mesma resposta vai também pro WhatsApp dele. O chat do link só aparece
    // pra quem está com a página aberta: quem pediu e fechou o navegador nunca
    // ficava sabendo, e do lado da loja parecia respondido.
    //
    // O `cliente_ref` do chat É o telefone. Sem telefone (conversa antiga, ou
    // canal app sem cadastro) não dá pra mandar — aí fica só no link mesmo, e a
    // tela diz isso em vez de deixar a loja achando que o cliente foi avisado.
    const tel = String(cliente_ref || '').replace(/\D/g, '')
    if (tel.length >= 10) {
      const { data, error: errZap } = await supabase.functions.invoke('whatsapp-connect', {
        // Gente digitou: o robô cala nesse número por umas horas (mig 0228).
        body: { action: 'send_message', phone: tel, text: txt, espelhar_no_chat: false, assumir_conversa: true },
      })
      setChatAviso(data?.ok
        ? { ok: true, txt: '✓ Enviado aqui e no WhatsApp do cliente.' }
        : { ok: false, txt: '⚠️ Ficou só aqui no link — no WhatsApp não foi: ' + (data?.erro || errZap?.message || 'WhatsApp da loja desconectado.') })
      // Respondeu = assumiu, e isso NÃO depende de o WhatsApp ter aceitado a
      // mensagem. O alarme tocando enquanto a pessoa digita a resposta é o
      // jeito mais rápido de ela desligar o som — e aí ela perde os chamados de
      // verdade. Se o envio falhou, o aviso acima já diz; o sino não tem nada a
      // ver com isso.
      const chamado = chamados.find(c => String(c.phone).replace(/\D/g, '').endsWith(tel.slice(-8)))
      if (chamado) await atenderChamado(chamado.id)
      // E o robô sai de cena enquanto a pessoa atende. Quem faz isso de dentro
      // do whatsapp-connect é o envio bem-sucedido; aqui a gente garante o
      // mesmo mesmo quando o WhatsApp da loja está fora do ar.
      if (empresa?.id) {
        await supabase.from('whatsapp_bot_pausado').upsert({
          empresa_id: empresa.id, phone: tel,
          pausado_em: new Date().toISOString(),
          expira_em: new Date(Date.now() + 12 * 60 * 60 * 1000).toISOString(),
          motivo: 'loja assumiu a conversa',
        }, { onConflict: 'empresa_id,phone' })
      }
      setBotPausado(true)
    } else {
      setChatAviso({ ok: false, txt: 'ℹ️ Esta conversa não tem telefone — a resposta fica só no link da loja.' })
    }
    setEnviandoChat(false)
  }

  // ── Catálogo: carrega os produtos da loja ───────────────────
  // Só serve ao painel Catálogo (pausar item), e NÃO devolve nada. Quem precisa
  // do catálogo com os complementos usa carregarCatalogoCompleto() lá de cima.
  const carregarCatalogo = useCallback(async () => {
    if (!empresa) return
    setLoadingCatalogo(true)
    const { data } = await supabase
      .from('produtos')
      .select('id, nome, preco_venda, preco_custo, categoria, disponivel_delivery, destaque, controla_estoque')
      .eq('empresa_id', empresa.id)
      .is('arquivado_em', null)
      .order('nome', { ascending: true })
    setCatalogo(data || [])
    // Saldo de hoje, pra entrada mostrar em cima do que já tem. Falhar aqui não
    // pode derrubar o painel: sem saldo o botão de entrada ainda funciona.
    try {
      const { data: saldos } = await supabase.from('estoque_saldo').select('produto_id, quantidade_atual')
      setSaldoEstoque(Object.fromEntries((saldos ?? []).map(s => [s.produto_id, Number(s.quantidade_atual) || 0])))
    } catch { /* segue sem o saldo */ }
    // A ordem das categorias é a MESMA do cardápio (tabela categorias). Ordenar
    // por nome aqui deixaria a lista do painel numa ordem e a da loja em outra —
    // e quem pausa item procura pela ordem que conhece.
    const { data: cats } = await supabase
      .from('categorias').select('nome, ordem').eq('empresa_id', empresa.id)
    setOrdemCategorias(Object.fromEntries((cats ?? []).map(c => [c.nome, Number(c.ordem ?? 0)])))
    // Complementos aninhados por produto (estilo iFood): cada produto abre seus
    // grupos ("subcategorias") e opções, cada um pausável individualmente.
    const { data: vinc } = await supabase
      .from('produto_complemento_grupos')
      .select('produto_id, ordem, min_override, max_override, complemento_grupos(id, nome, min, max, disponivel, regra_preco, complemento_opcoes(id, nome, preco_adicional, disponivel, ordem)), produtos!inner(empresa_id, nome)')
      .eq('produtos.empresa_id', empresa.id)
      .order('ordem')
    const porProduto = {}
    const uso = {}
    for (const v of (vinc ?? [])) {
      const g = v.complemento_grupos
      if (!g) continue
      // Quem mais usa esta lista. É o que a tela vai dizer em voz alta.
      ;(uso[g.id] ??= []).push(v.produtos?.nome ?? 'produto')
      const opcoes = (g.complemento_opcoes ?? [])
        .sort((a, b) => (a.ordem ?? 0) - (b.ordem ?? 0))
      ;(porProduto[v.produto_id] ??= []).push({
        id: g.id, nome: g.nome, min: v.min_override ?? g.min ?? 0, max: v.max_override ?? g.max ?? 1, ordem: v.ordem ?? 0,
        regra_preco: g.regra_preco ?? 'somar', disponivel: g.disponivel !== false, opcoes,
      })
    }
    for (const pid in porProduto) porProduto[pid].sort((a, b) => (a.ordem ?? 0) - (b.ordem ?? 0))
    setComplementosPorProduto(porProduto)
    setUsoDaLista(uso)
    setLoadingCatalogo(false)
  }, [empresa])

  // Dá a ESTE produto uma cópia própria de uma lista compartilhada. O resto
  // dos produtos continua na lista velha. Quem faz a cópia é o banco, numa
  // operação só (`complemento_separar_lista`, mig 0330) - se fosse em três
  // idas daqui, uma falha no meio deixaria lista pela metade.
  async function separarListaDoProduto(prod, g) {
    const outros = (usoDaLista[g.id] ?? []).filter(n => n !== prod.nome)
    const ok = window.confirm(
      `A lista "${g.nome}" é usada também por: ${outros.join(', ')}.

`
      + `Criar uma cópia só pra "${prod.nome}"? A partir daí, o que você pausar aqui não mexe nos outros.`)
    if (!ok) return
    setSeparandoLista(g.id)
    const { error } = await supabase.rpc('complemento_separar_lista', { p_produto: prod.id, p_grupo: g.id })
    setSeparandoLista(null)
    if (error) { window.alert(recadoDeErro(error, 'separar a lista')); return }
    await carregarCatalogo()
  }

  function toggleExpandirCat(produtoId) {
    setCatExpandido(prev => {
      const n = new Set(prev)
      n.has(produtoId) ? n.delete(produtoId) : n.add(produtoId)
      return n
    })
  }

  // Entrada de estoque direto do Catálogo. Só soma, e só em produto que controla
  // estoque — nos outros o número não quer dizer nada e o botão nem aparece.
  async function lancarEntradaEstoque(prod) {
    const qtd = Number(String(entradaQtd).replace(',', '.'))
    if (!Number.isFinite(qtd) || qtd <= 0) return
    setSalvandoEntrada(true)
    try {
      const { error } = await supabase.from('estoque_movimentos').insert({
        empresa_id: empresa.id,
        produto_id: prod.id,
        tipo: 'entrada',
        quantidade: qtd,
        motivo: 'compra',
        observacao: 'Entrada pelo Catálogo',
      })
      if (error) throw error
      setSaldoEstoque(prev => ({ ...prev, [prod.id]: (Number(prev[prod.id]) || 0) + qtd }))
      setEntradaAberta(null)
      setEntradaQtd('')
      setErroEntrada(null)
    } catch (e) {
      setErroEntrada(e.message || 'Não deu pra lançar a entrada.')
    } finally {
      setSalvandoEntrada(false)
    }
  }

  // Baixa por desperdício: vira custo no Financeiro E sai do estoque.
  // O prejuízo é o que a loja PAGOU no produto — por isso custo, não venda.
  // Sem custo cadastrado cai pro preço de venda, que é o número que ela tem.
  async function lancarBaixaDesperdicio(prod) {
    const qtd = Number(String(baixaQtd).replace(',', '.'))
    const motivo = baixaMotivo.trim()
    if (!Number.isFinite(qtd) || qtd <= 0) { setErroBaixa('Diga quantos se perderam.'); return }
    if (!motivo) { setErroBaixa('Descreva o que aconteceu.'); return }
    // Motivo só com número é quantidade digitada na caixa errada — foi o que
    // aconteceu no Lá em Casa (23/10), duas vezes, com motivo "5" e "7".
    // Deixar passar grava uma baixa errada E inventa um motivo que ninguém
    // escreveu, bem no registro que existe pra ser conferido depois.
    if (/^[\d\s.,]+$/.test(motivo)) {
      setErroBaixa('Escreva o que aconteceu, não a quantidade (a quantidade é na caixinha de cima).')
      return
    }
    setSalvandoBaixa(true)
    setErroBaixa(null)
    try {
      const unit = Number(prod.preco_custo) > 0 ? Number(prod.preco_custo) : Number(prod.preco_venda) || 0
      const { error } = await supabase.rpc('imprevisto_registrar', {
        p_descricao: `${prod.nome} — ${motivo}`,
        p_valor: Math.round(unit * qtd * 100) / 100,
        p_data: null,
        p_produto_id: prod.id,
        p_quantidade: qtd,
      })
      if (error) throw error
      if (prod.controla_estoque !== false) {
        setSaldoEstoque(prev => ({ ...prev, [prod.id]: (Number(prev[prod.id]) || 0) - qtd }))
      }
      setOkBaixa({ produtoId: prod.id, texto: `Baixa registrada — ${fmt(unit * qtd)} no Financeiro de hoje.` })
      setBaixaAberta(null)
      setBaixaQtd('1')
      setBaixaMotivo('')
      setTimeout(() => setOkBaixa(null), 6000)
    } catch (e) {
      setErroBaixa(e.message || 'Não deu pra registrar a baixa.')
    } finally {
      setSalvandoBaixa(false)
    }
  }

  // Categorias nascem fechadas: numa loja com 200 produtos o lojista rolava a
  // lista inteira pra achar o item. Abre só a que ele clicar.
  function toggleCategoriaCat(categoria) {
    setCatCatsAbertas(prev => {
      const n = new Set(prev)
      n.has(categoria) ? n.delete(categoria) : n.add(categoria)
      return n
    })
  }

  useEffect(() => {
    if (painelDireito === 'catalogo') carregarCatalogo()
  }, [painelDireito, carregarCatalogo])

  // Pausa/reativa uma opção de complemento (ex.: "Frango Assado" acabou).
  async function togglePausarOpcao(produtoId, grupoId, op) {
    const novo = op.disponivel === false // se está pausada, reativa
    setPausandoId(op.id)
    const patch = (val) => setComplementosPorProduto(prev => ({
      ...prev,
      [produtoId]: (prev[produtoId] ?? []).map(g => g.id !== grupoId ? g : {
        ...g, opcoes: g.opcoes.map(o => o.id === op.id ? { ...o, disponivel: val } : o),
      }),
    }))
    patch(novo)
    const { error } = await supabase.from('complemento_opcoes').update({ disponivel: novo }).eq('id', op.id)
    setPausandoId(null)
    if (error) patch(op.disponivel)
  }

  // Pausa/reativa a subcategoria inteira (ex.: acabou o feijão → some o grupo todo).
  async function togglePausarGrupo(produtoId, grupo) {
    const novo = grupo.disponivel === false // se está pausado, reativa
    setPausandoId(grupo.id)
    const patch = (val) => setComplementosPorProduto(prev => ({
      ...prev,
      [produtoId]: (prev[produtoId] ?? []).map(g => g.id === grupo.id ? { ...g, disponivel: val } : g),
    }))
    patch(novo)
    const { error } = await supabase.from('complemento_grupos').update({ disponivel: novo }).eq('id', grupo.id)
    setPausandoId(null)
    if (error) patch(grupo.disponivel)
  }

  // Pausa/reativa um item — pausado some da loja online na hora.
  // Pausar aqui pausa TAMBÉM na tela Produtos (`ativo`), e vice-versa: eram dois
  // interruptores e o produto sumia da vitrine parecendo ativo no cadastro
  // (baldes da CDBom, 29/09).
  async function togglePausarProduto(prod) {
    const novo = !prod.disponivel_delivery
    setPausandoId(prod.id)
    setCatalogo(prev => prev.map(p => p.id === prod.id ? { ...p, disponivel_delivery: novo } : p))
    const { error } = await supabase
      .from('produtos')
      .update({ disponivel_delivery: novo, ativo: novo })
      .eq('id', prod.id)
    setPausandoId(null)
    if (error) {
      // reverte em caso de falha
      setCatalogo(prev => prev.map(p => p.id === prod.id ? { ...p, disponivel_delivery: prod.disponivel_delivery } : p))
    }
  }

  // Estrela da Loja Online (mig 0258), pelo celular: põe ou tira o item da
  // faixa "Destaques" do topo do cardápio.
  async function toggleDestaqueProduto(prod) {
    const novo = !prod.destaque
    setCatalogo(prev => prev.map(p => p.id === prod.id ? { ...p, destaque: novo } : p))
    const { error } = await supabase.from('produtos').update({ destaque: novo }).eq('id', prod.id)
    if (error) setCatalogo(prev => prev.map(p => p.id === prod.id ? { ...p, destaque: !novo } : p))
  }

  // ── Ref para o intervalo do loop de som ───────────────────
  const somLoopRef = useRef(null)
  // Ids dos pedidos "aguardando" que esta tela já viu. Começa null pra primeira
  // carga entrar calada (ver carregarPedidos).
  const vistosRef = useRef(null)
  const papelTentadoRef = useRef(new Set())   // pedidos que a recarga já tentou imprimir

  function iniciarLoopSom() {
    if (!somAtivoConfig()) return
    if (somLoopRef.current) return // já rodando
    tocarSom()
    somLoopRef.current = setInterval(tocarSom, 3000)
  }

  function pararLoopSom() {
    if (somLoopRef.current) {
      clearInterval(somLoopRef.current)
      somLoopRef.current = null
    }
  }

  // ── Atualiza <title> com contagem ──────────────────────────
  const total = pedidos.length
  useEffect(() => {
    document.title = total > 0 ? `(${total}) Gestor` : 'Gestor'
    return () => { document.title = 'CRM' }
  }, [total])

  // ── Para o loop de som quando não há mais pedidos aguardando ─
  useEffect(() => {
    const temAguardando = pedidos.some(p => p.status === 'aguardando')
    if (!temAguardando) {
      pararLoopSom()
    }
  }, [pedidos]) // eslint-disable-line react-hooks/exhaustive-deps

  // ── Sincroniza estado de loja com empresa ─────────────────
  useEffect(() => {
    if (empresa) setLojaAberta(empresa.delivery_ativo ?? false)
  }, [empresa])

  // Feriados/folgas da loja: entram na conta do "auto-fecha pelo horário" logo abaixo.
  useEffect(() => {
    if (!empresa?.id) return
    let vivo = true
    carregarExcecoes(supabase, empresa.id).then(e => { if (vivo) setExcecoesLoja(e) })
    return () => { vivo = false }
  }, [empresa?.id])

  // ── Fecha E REABRE sozinho pelo horário de funcionamento ───
  //
  // Só fechava. Numa grade com intervalo (08:30-12:00 e 14:00-18:00) a loja
  // fechava ao meio-dia e continuava fechada no cardápio online depois das
  // 14:00, com o lojista vendo "Loja aberta" no botão dele — quem apagou foi
  // outro aparelho, e o botão de cá nunca soube. Foi o que aconteceu com a
  // CD Bom em 10/09/2026.
  //
  // Reabrir só vale pra quem foi fechado PELO HORÁRIO. Loja que fechou na mão
  // (acabou o produto, cozinha lotada) fica fechada até a loja mandar abrir.
  useEffect(() => {
    if (!empresa) return
    function verificarHorario() {
      const noHorario = lojaAbertaPorHorario(empresa, excecoesLoja)
      if (!noHorario) {
        setLojaAberta(prev => {
          if (prev) {
            supabase.from('empresas')
              .update({ delivery_ativo: false, delivery_fechado_por: 'horario' })
              .eq('id', empresa.id).then(() => {})
          }
          return false
        })
        return
      }
      // Voltou o horário e quem fechou foi o relógio: abre de novo.
      //
      // 'sem_gestor' entra junto (17/10/2026): a loja que fechou porque NINGUÉM
      // estava no painel reabre no instante em que alguém abre o painel — e o
      // painel sendo esta tela, chegar aqui já é a prova de que tem gente. A
      // rotina do servidor também reabre, mas só de 3 em 3 min; esperar isso
      // seria deixar a loja fechada com o dono olhando pra ela.
      //
      // 'manual' continua de fora, de propósito: quem fechou na mão (acabou o
      // produto, cozinha lotada) abre na mão.
      if (empresa.delivery_fechado_por === 'horario' || empresa.delivery_fechado_por === 'sem_gestor') {
        setLojaAberta(prev => {
          if (!prev) {
            supabase.from('empresas')
              .update({ delivery_ativo: true, delivery_fechado_por: null })
              .eq('id', empresa.id).then(() => {})
          }
          return true
        })
      }
    }
    verificarHorario()
    const id = setInterval(verificarHorario, 60_000)
    return () => clearInterval(id)
    // excecoesLoja entra na lista: elas chegam depois da empresa e mudam a resposta
    // (num feriado marcado, o auto-fecha só age quando a lista já carregou).
  }, [empresa, excecoesLoja]) // eslint-disable-line react-hooks/exhaustive-deps

  // ── Heartbeat: sinaliza que o painel está online ───────────
  // Atualiza last_heartbeat_at a cada 60s enquanto a aba estiver aberta.
  // O portal mostra "Aberta" só se o heartbeat chegou há menos de 2 min.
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

  // ── Busca inicial: todos os pedidos ativos (não finalizados) ──
  // Esta função roda MUITO: na abertura, a cada 30s no polling, toda vez que o
  // dono volta pra aba e sempre que o realtime reconecta. Só a PRIMEIRA carga
  // de cada loja mostra o esqueleto; as outras trocam os dados por baixo, com
  // o quadro no lugar. Antes ela acendia o esqueleto sempre, então o painel
  // piscava inteiro de 30 em 30 segundos e a cada volta pra tela — parecia
  // que o sistema tinha recarregado sozinho.
  const carregadoDe = useRef(null)
  const carregarPedidos = useCallback(async () => {
    if (!empresa) return
    if (carregadoDe.current !== empresa.id) setCarregando(true)
    const { data } = await supabase
      .from('pedidos_delivery')
      .select('*')
      .eq('empresa_id', empresa.id)
      .not('status', 'in', '("entregue","cancelado","aguardando_pagamento")')
      .order('created_at', { ascending: true }) // mais antigos primeiro — urgência visual natural
    const lista = data || []

    // PEDIDO QUE APARECEU SEM O AVISO EM TEMPO REAL TAMBÉM TOCA.
    //
    // Até aqui a campainha dependia SÓ do evento do websocket chegar com a tela
    // aberta. Websocket no celular cai sozinho (tela bloqueada, wifi trocando,
    // 4G oscilando): o pedido entrava na recarga seguinte, calado, e a loja só
    // descobria olhando. Foi o que aconteceu no pedido #1006 (25/09).
    //
    // A primeira carga não toca — senão abrir o painel com pedido na fila
    // viraria escândalo. Daí em diante, "aguardando" que não estava na lista
    // anterior toca igual.
    {
      const aguardando = lista.filter(p => p.status === 'aguardando').map(p => p.id)
      const conhecidos = vistosRef.current
      if (conhecidos) {
        const novos = aguardando.filter(id => !conhecidos.has(id))
        if (novos.length) {
          console.log('[som] pedido novo apareceu na recarga, sem evento do tempo real:', novos)
          iniciarLoopSom()
        }
      }
      vistosRef.current = new Set(aguardando)
    }

    // O PAPEL TAMBÉM NÃO PODE DEPENDER SÓ DO EVENTO DO WEBSOCKET (06/11/2026, Marajó).
    //
    // Mesmo problema do som, só que pior: o pedido entrava na recarga calado e a
    // térmica Bluetooth nunca recebia nada — o dono via o pedido na tela e o papel
    // não saía (#582 e #584 do Marajó; só o #583 imprimiu, porque o evento chegou).
    // Aqui, todo pedido aceito (ou aguardando, que o autoImprimir ignora) recente
    // que ainda não foi tentado nesta sessão tenta imprimir. Quem desempata
    // duplicidade é o banco (reservar_impressao), então outro aparelho que já
    // imprimiu faz esta tentativa virar nada.
    try {
      const tentados = papelTentadoRef.current
      const janelaMs = (carregadoDe.current === empresa.id ? 30 : 10) * 60_000
      const agora = Date.now()
      for (const p of lista) {
        if (tentados.has(p.id)) continue
        if (!['aguardando', 'confirmado'].includes(p.status)) continue
        const desde = new Date(p.aguardando_desde || p.created_at).getTime()
        if (!desde || agora - desde > janelaMs) { tentados.add(p.id); continue }
        if (p.status === 'confirmado') {
          tentados.add(p.id)
          const guardado = p.agendado_para && aguardandoHora(horaDeLiberar(p), Number(empresa?.agendamento_libera_min ?? 45))
          if (!guardado && deveAutoImprimir() && !fwcImprimeRef.current) autoImprimirPedido(p)
        }
      }
    } catch { /* papel é melhor esforço — nunca quebra a recarga */ }

    setPedidos(lista)
    carregadoDe.current = empresa.id
    setCarregando(false)
  }, [empresa])

  // Carrega os entregadores da loja (para atribuir aos pedidos)
  useEffect(() => {
    if (!empresa) return
    supabase
      .from('profiles')
      .select('id, nome, entregador_encosto, entregador_desconto_ativo, entregador_desconto_valor, entregador_desconto_tipo, entregador_desconto_loja_ativo, entregador_desconto_loja_valor, entregador_desconto_loja_tipo')
      .eq('empresa_id', empresa.id)
      .eq('perfil', 'entregador')
      .eq('ativo', true)
      .order('nome')
      .then(({ data }) => setEntregadores(data || []))
  }, [empresa])

  // Pré-aquece o catálogo (produtos + complementos) pro modal de venda/edição
  // abrir instantâneo, sem o "Carregando produtos..." aparecer.
  useEffect(() => {
    if (empresa?.id) carregarCatalogoCompleto(empresa.id).catch(() => {})
  }, [empresa])

  // Mesas abertas (autoatendimento por QR) — o gestor vê os pedidos das mesas
  // no quadro, junto com delivery/iFood, com o nome da mesa.
  useEffect(() => {
    if (!empresa?.id) return
    let ativo = true
    // Mesma trava do Salão: cada aviso do tempo real dispara uma releitura, e
    // numa noite cheia duas correm juntas. A que saiu ANTES pode chegar DEPOIS
    // e repintar a mesa recém-liberada como "aguardando ADM" — azul de novo,
    // sozinha. Só a leitura mais nova pinta, e nenhuma pinta por cima de um
    // fechamento que aconteceu enquanto ela estava no ar.
    async function carregarComandas() {
      const minhaVez = ++comandasSeqRef.current
      const comecouEm = Date.now()
      const { data } = await supabase
        .from('comandas')
        .select('id, numero_mesa, tipo, nome_cliente, created_at, status, fechamento_pendente, preconta_pedida_em, preconta_sem_taxa, fechada_por, comanda_itens(id, nome, quantidade, preco_unitario, status, observacao, setor, isento_taxa), comanda_adiantamentos(id, valor, forma, quem)')
        .eq('empresa_id', empresa.id)
        .in('status', ['aberta', 'aguardando_conferencia'])
        .order('numero_mesa')
      const lista = data ?? []
      // Conta da mesa: o garçom fecha no celular (sem impressora) e a mesa vira
      // "aguardando_conferencia". É AQUI, no gestor da loja (com a térmica/app FWC),
      // que a conta sai impressa. Dedupe por id; na 1ª carga não imprime as antigas.
      // Imprime se HÁ como imprimir: app FWC ativo OU auto do navegador ligado —
      // a conta não tem impressão pelo app (ele não escuta status da comanda), então
      // quem dispara é sempre o gestor (imprimirHtml roteia pro app ou navegador).
      // Pré-conta pedida pelo garçom (mig 0186): o celular dele não tem
      // impressora, então ele carimba a comanda e QUEM TIRA O PAPEL É AQUI.
      // Só carimbo posterior à abertura desta tela — senão, a cada F5 sairia de
      // novo a pré-conta de todas as mesas do dia.
      for (const c of lista) {
        if (!c.preconta_pedida_em) continue
        const quando = new Date(c.preconta_pedida_em).getTime()
        if (!Number.isFinite(quando) || quando < abertoEmRef.current) continue
        if (precontaFeitaRef.current.get(c.id) === quando) continue
        // Celular SEM impressora conectada não disputa a vez: se ganhasse, ninguém
        // imprimia (DayCakes, 09/11/2026 — o 2º celular com o Painel aberto levava
        // a vez e a pré-conta não saía). PC/tablet de mesa segue como antes.
        if (aparelhoMovel()) {
          if (Date.now() - quando > 180_000) continue   // pedido velho: não sai de surpresa depois que a impressora reconectar
          // Este aparelho acabou de falhar numa pré-conta: deixa a vez pra outro.
          if (Date.now() < precontaFalhouAteRef.current) continue
          if (!(await podeImprimirAqui('conta'))) continue
        }
        precontaFeitaRef.current.set(c.id, quando)
        // O carimbo chega a TODO Painel aberto (PC, tablet, outra aba): a vez de
        // imprimir é dada no banco a UM só (mig 0441). Falha do banco = imprime
        // (melhor repetir que ficar sem a pré-conta).
        const carimbo = c.preconta_pedida_em
        supabase.rpc('reservar_preconta', { p_comanda: c.id, p_carimbo: carimbo, p_quem: quemSouEu() })
          .then(({ data, error }) => {
            if (!error && data === false) return
            imprimirPreContaMesa(c).then(saiu => { if (!saiu && !error) devolverVezPreConta(c.id, carimbo) })
          }, () => imprimirPreContaMesa(c))
      }

      const aguardando = lista.filter(c => c.status === 'aguardando_conferencia')
      const primeira = contaMesaImpressaRef.current === null
      if (primeira) contaMesaImpressaRef.current = new Set()
      // `conta_impressa` = quem fechou já imprimiu a conta na própria tela do Salão.
      // Sem isso, com o painel aberto noutra aba, sairiam duas vias da mesma conta.
      const novas = aguardando.filter(c => !contaMesaImpressaRef.current.has(c.id) && !c.fechamento_pendente?.conta_impressa)
      novas.forEach(c => contaMesaImpressaRef.current.add(c.id))
      if (!primeira && (fwcImprimeRef.current || deveAutoImprimir())) novas.forEach(imprimirContaMesa)
      if (minhaVez !== comandasSeqRef.current || comandaEscritaRef.current > comecouEm) return
      if (ativo) setComandas(lista)
    }
    carregarComandas()
    const ch = supabase
      .channel(`painel_comandas_${empresa.id}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'comandas', filter: `empresa_id=eq.${empresa.id}` }, carregarComandas)
      // Segunda via pedida de um aparelho sem impressora (mig 0333): quem está com a
      // térmica tira o papel. Carimbo anterior à abertura desta tela é ignorado.
      .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'comandas', filter: `empresa_id=eq.${empresa.id}` }, (payload) => {
        const stamp = payload.new?.segunda_via_pedida_em
        if (!stamp) return
        const quando = new Date(stamp).getTime()
        if (!Number.isFinite(quando) || quando < abertoEmRef.current) return
        if (segundaViaFeitaRef.current.get(payload.new.id) === quando) return
        segundaViaFeitaRef.current.set(payload.new.id, quando)
        imprimirSegundaViaPedida(payload.new.id)
      })
      // Reimpressão da comanda da cozinha pedida de outro aparelho (mig 0443).
      .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'comandas', filter: `empresa_id=eq.${empresa.id}` }, (payload) => {
        const ped = payload.new?.reimpressao_pedida
        if (!ped?.em || !Array.isArray(ped.ids) || !ped.ids.length) return
        const quando = new Date(ped.em).getTime()
        if (!Number.isFinite(quando) || quando < abertoEmRef.current) return
        if (reimpressaoFeitaRef.current.get(payload.new.id) === quando) return
        reimpressaoFeitaRef.current.set(payload.new.id, quando)
        imprimirReimpressaoPedida(payload.new.id, ped)
      })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'comanda_itens', filter: `empresa_id=eq.${empresa.id}` }, (payload) => {
        carregarComandas()
        if (payload.eventType === 'INSERT') agendarImpressaoMesa(payload.new)
      })
      .subscribe()
    const id = setInterval(carregarComandas, 30_000)
    return () => { ativo = false; ch.unsubscribe(); clearInterval(id) }
  }, [empresa])

  // Marcar itens da mesa como prontos direto pelo gestor (pra quem não usa a
  // Cozinha/KDS — já imprime tudo). O cliente é avisado igual (acompanha no cel).
  async function handleMesaPronto(comanda) {
    const ids = (comanda.comanda_itens ?? [])
      .filter(it => it.status !== 'pronto' && it.status !== 'entregue').map(it => it.id)
    if (!ids.length) return
    setComandas(cs => cs.map(c => c.id === comanda.id
      ? { ...c, comanda_itens: (c.comanda_itens ?? []).map(it => ids.includes(it.id) ? { ...it, status: 'pronto' } : it) }
      : c))
    await supabase.from('comanda_itens').update({ status: 'pronto' }).in('id', ids)
  }
  // `item` pode ser um grupo da linha do card (vários lançamentos do mesmo
  // produto): marca os que ainda faltam.
  async function handleMesaItemPronto(comanda, item) {
    const ids = (item.itens ?? [item]).filter(it => it.status !== 'pronto' && it.status !== 'entregue').map(it => it.id)
    if (!ids.length) return
    setComandas(cs => cs.map(c => c.id === comanda.id
      ? { ...c, comanda_itens: (c.comanda_itens ?? []).map(it => ids.includes(it.id) ? { ...it, status: 'pronto' } : it) }
      : c))
    await supabase.from('comanda_itens').update({ status: 'pronto' }).in('id', ids)
  }
  // ADM ajusta o preço de UM item da comanda (ex.: açaí no peso, que só tem valor
  // depois de pesar). Grava direto no comanda_itens — total do card e da conta
  // recalculam sozinhos. Só admin/super_admin (podeFinanceiro).
  async function handleEditarPrecoMesaItem(comanda, item, novoPreco) {
    const preco = Math.max(0, Math.round(Number(novoPreco) * 100) / 100)
    if (!Number.isFinite(preco)) return
    const ids = (item.itens ?? [item]).map(it => it.id)
    setComandas(cs => cs.map(c => c.id === comanda.id
      ? { ...c, comanda_itens: (c.comanda_itens ?? []).map(it => ids.includes(it.id) ? { ...it, preco_unitario: preco } : it) }
      : c))
    const { error } = await supabase.from('comanda_itens').update({ preco_unitario: preco }).in('id', ids)
    if (error) alert(recadoDeErro(error, 'salvar o preço'))
  }

  // Auto-imprime o pedido da mesa (comanda). Junta os itens que chegam quase
  // juntos (mesmo envio do cliente) num cupom só, com pequeno atraso.
  function agendarImpressaoMesa(item) {
    // Se o app FWC está ativo, ELE imprime a mesa sozinho (escuta comanda_itens).
    // O navegador só imprime mesa quando o app não está no comando (evita 2 vias).
    // A tela do Salão já imprimiu estes itens na térmica deste aparelho, na hora
    // do envio. Sem esta marca sairiam duas vias da mesma comanda.
    const jaSaiu = window.__fwcMesaImpressa
    if (jaSaiu?.has(item.id)) { jaSaiu.delete(item.id); return }
    // ANTES: `fwcImprimeRef.current` fazia o Painel se calar quando o app FWC
    // estava vivo, assumindo que o app ia imprimir sozinho pelo tempo real.
    // 12/10/2026, O Braseiro: o app estava vivo e CEGO (sessao vencida, e
    // `comanda_itens` e a unica tabela do caminho sem leitura publica). Quem
    // enviava do celular do garcom - que nao tem impressora nenhuma - ficava sem
    // papel em lugar nenhum, e ninguem via erro.
    // Agora o Painel EMPURRA a comanda pro app: ele esta logado e ja tem o item
    // na mao. O app pula os ids que ja imprimiu, entao nao sai 2 via.
    // 27/10/2026, Braseiro Trailer: o app estava neste PC mas o "imprimir automático"
    // do Painel estava desligado — o Painel se calava e o pedido do celular ficava sem
    // papel. App FWC presente já basta pra empurrar (ele pula id repetido).
    if (!(deveAutoImprimir() || fwcImprimeRef.current) || (item.status && item.status !== 'pendente')) return
    const cid = item.comanda_id
    const buf = mesaPrintRef.current
    if (!buf[cid]) buf[cid] = { itens: [], timer: null }
    buf[cid].itens.push(item)
    clearTimeout(buf[cid].timer)
    buf[cid].timer = setTimeout(() => flushImpressaoMesa(cid), 1500)
  }
  // Dados extras pro cabeçalho da comanda da cozinha (salão, atendente, pessoas, rodapé).
  async function infoComandaCozinha(cid) {
    const info = { numero: '?', rotulo: '', area: '', atendente: '', pessoas: 0, rodape: empresa?.rodape_cozinha || '' }
    try {
      const { data: c } = await supabase.from('comandas').select('numero_mesa, tipo, nome_cliente, num_pessoas, garcom_id, mesa_id').eq('id', cid).maybeSingle()
      if (c) {
        if (c.numero_mesa != null) info.numero = c.numero_mesa
        info.rotulo = rotuloComanda(c)
        info.pessoas = c.num_pessoas || 0
        if (c.garcom_id) { const { data: g } = await supabase.from('profiles').select('nome').eq('id', c.garcom_id).maybeSingle(); if (g?.nome) info.atendente = String(g.nome).split(' ')[0] }
        if (c.mesa_id) { const { data: m } = await supabase.from('mesas').select('nome').eq('id', c.mesa_id).maybeSingle(); if (m?.nome) info.area = m.nome }
      }
      if (!info.rodape && empresa?.id) { const { data: e } = await supabase.from('empresas').select('rodape_cozinha').eq('id', empresa.id).maybeSingle(); if (e?.rodape_cozinha) info.rodape = e.rodape_cozinha }
    } catch (e) { /* segue com o que tiver */ }
    return info
  }

  // Se a térmica Bluetooth do celular estiver ligada, é ELA quem imprime.
  // Só o delivery passava por aqui: a loja que imprime pelo celular não recebia
  // comanda de mesa nenhuma, porque o caminho de mesa ia direto pro app FWC /
  // navegador — que no celular não existe. Devolve true se a Bluetooth deu conta.
  async function viaBluetooth(tipo, dados) {
    try {
      const mod = await import('../utils/imprimirBluetooth')
      if (!mod.imprimeOrigem('mesa')) return mod.estaConectada()   // desligado aqui: assunto encerrado
      return await mod.imprimirMesaSeConectada(tipo, dados)
    } catch { return false }   // sem Bluetooth neste aparelho
  }

  // Impressão AUTOMÁTICA no celular com a térmica Bluetooth caída não pode
  // cair no navegador: a janela "Selec. impressora" do Android abre sozinha por
  // cima do Painel a cada pré-conta, no meio do atendimento (Saidera, 13/09).
  // No PC o navegador continua sendo a rede de segurança.
  const semJanelaDoNavegador = () => aparelhoMovel()

  async function flushImpressaoMesa(cid) {
    const entry = mesaPrintRef.current[cid]
    delete mesaPrintRef.current[cid]
    if (!entry?.itens?.length) return
    const info = await infoComandaCozinha(cid)
    const dados = {
      numeroMesa: info.numero, rotulo: info.rotulo,
      nomeLoja: empresa?.nome,
      area: info.area, atendente: info.atendente, pessoas: info.pessoas, rodape: info.rodape,
      itens: entry.itens.map(i => ({ nome: i.nome, quantidade: i.quantidade, observacao: i.observacao, setor: i.setor })),
    }
    if (await viaBluetooth('comanda', dados)) return
    // "Não imprime" vale em qualquer impressora, não só na Bluetooth: a loja
    // disse que ali não precisa de papel.
    const paraPapel = dados.itens.filter(i => i.setor !== 'nenhum')
    if (!paraPapel.length) return
    // Vai pelo mesmo caminho do Salão: o app recebe a comanda PRONTA (layout
    // nativo, e o `setor` de cada item decide cozinha x bar lá dentro), com os
    // ids pra ele não repetir. Só cai no HTML se não houver app neste aparelho.
    await imprimirComandaMesaApp({
      ...dados, itens: paraPapel,
      comandaId: cid,
      ids: entry.itens.map(i => i.id),
      auto: true,
    })
  }

  // A CONTA da mesa também respeita o filtro "Mesa" deste PC: se a Mesa está
  // DESLIGADA aqui, este PC não imprime nem a comanda da cozinha nem a conta.
  // (fwcFiltros null = sem filtro = imprime tudo, como antes.)
  // Pré-conta pedida do celular do garçom: guarda o que já saiu (por comanda e
  // por carimbo) pra não repetir a cada recarga da lista, que roda de 30 em 30s.
  const precontaFeitaRef = useRef(new Map())
  const segundaViaFeitaRef = useRef(new Map())
  const reimpressaoFeitaRef = useRef(new Map())
  const reimpressaoPedidoFeitaRef = useRef(new Map())
  const abertoEmRef = useRef(Date.now())
  const precontaFalhouAteRef = useRef(0)

  // PRÉ-CONTA QUE NÃO SAIU DEVOLVE A VEZ (Saidera, 09 e 12/11/2026).
  //
  // A vez de imprimir é dada no banco ANTES de imprimir. Quando o aparelho que
  // ganhou achava que estava ligado na térmica mas não estava (Bluetooth caído,
  // aba em segundo plano), o papel não saía e ninguém tentava de novo: a mesa 6
  // foi pedida 7 vezes em 2 minutos sem papel. Só saía fechando a conta final,
  // que não passa por essa disputa.
  //
  // Agora quem falha: apaga a reserva, fica 1 minuto fora da disputa e carimba
  // o pedido de novo, pra outro aparelho com a impressora ligada pegar. Só
  // recarimba pedido de menos de 1 minuto, pra dois aparelhos ruins não ficarem
  // jogando a vez um pro outro.
  async function devolverVezPreConta(comandaId, carimbo) {
    precontaFalhouAteRef.current = Date.now() + 60_000
    try {
      await supabase.from('impressao_preconta').delete()
        .eq('comanda_id', comandaId).eq('carimbo', carimbo)
      if (Date.now() - new Date(carimbo).getTime() > 60_000) return
      await supabase.from('comandas').update({ preconta_pedida_em: new Date().toISOString() })
        .eq('id', comandaId).eq('preconta_pedida_em', carimbo)
    } catch { /* melhor esforço */ }
  }

  // Quem pegou a vez, pra dar pra saber depois QUAL aparelho foi (antes era só
  // "painel" e não dava pra dizer qual dos 6 celulares da loja falhou).
  function quemSouEu() {
    let modelo = ''
    try {
      const ua = navigator.userAgent || ''
      const m = ua.match(/Android [\d.]+; ([^;)]+?)(?: Build\/[^;)]*)?[;)]/)
      modelo = m ? m[1] : (/iPhone/.test(ua) ? 'iPhone' : /Windows/.test(ua) ? 'Windows' : 'outro')
      if (/; wv\)/.test(ua)) modelo += ' app'
    } catch { /* ok */ }
    let bt = ''
    try { bt = window.__fwcBtConectada ? ' bt' : '' } catch { /* ok */ }
    return `painel ${modelo}${bt}`.slice(0, 60)
  }

  // Este aparelho tem COMO imprimir agora? (térmica Bluetooth conectada, ou app
  // FWC no PC). A vez de imprimir é dada no banco a UM só — se quem ganhasse a
  // vez fosse um aparelho sem impressora, o papel não sairia em lugar nenhum.
  // tipo 'conta': aparelho marcado como impressora da COZINHA não entra na
  // disputa — ele ganhava a vez da pré-conta e depois a descartava ('filtrado'),
  // e o papel não saía em lugar nenhum.
  async function podeImprimirAqui(tipo) {
    try {
      const bt = await import('../utils/imprimirBluetooth')
      if (bt.imprimeOrigem('mesa') && bt.estaConectada() && (tipo !== 'conta' || bt.imprimeConta())) return true
    } catch { /* sem Bluetooth */ }
    try {
      const mod = await import('../utils/imprimirCupom')
      if (await mod.appFwcDisponivel()) return true
    } catch { /* sem app */ }
    return false
  }

  // Reimpressão da comanda pedida pelo garçom (mig 0443): imprime SÓ os itens
  // que ele escolheu, mesmo que já tenham saído antes (é pedido explícito).
  async function imprimirReimpressaoPedida(comandaId, ped) {
    if (!(await podeImprimirAqui())) return
    const { data: vez, error: erroVez } = await supabase.rpc('reservar_preconta',
      { p_comanda: comandaId, p_carimbo: ped.em, p_quem: 'reimpressao' })
    if (!erroVez && vez === false) return   // outro aparelho já está imprimindo
    const { data: itens } = await supabase.from('comanda_itens')
      .select('id, nome, quantidade, observacao, setor').in('id', ped.ids)
    if (!itens?.length) return
    const info = await infoComandaCozinha(comandaId)
    const dados = {
      numeroMesa: info.numero, rotulo: info.rotulo, nomeLoja: empresa?.nome,
      area: info.area, atendente: info.atendente, pessoas: info.pessoas, rodape: info.rodape,
      itens: itens.map(i => ({ nome: i.nome, quantidade: i.quantidade, observacao: i.observacao, setor: i.setor })),
    }
    if (await viaBluetooth('comanda', dados)) return
    const paraPapel = dados.itens.filter(i => i.setor !== 'nenhum')
    if (!paraPapel.length) return
    // Sem `auto` e sem `ids`: o app imprime de novo (reimpressão manual).
    await imprimirComandaMesaApp({ ...dados, itens: paraPapel, comandaId })
  }

  // Segunda via de uma conta JÁ FECHADA, pedida por outro aparelho (mig 0333). A
  // comanda fechada não está na lista do painel: busca com os itens e imprime o
  // que foi cobrado de verdade (subtotal, taxa e total gravados no fechamento).
  async function imprimirSegundaViaPedida(comandaId) {
    const { data: c } = await supabase.from('comandas')
      .select('id, numero_mesa, tipo, nome_cliente, subtotal, taxa_servico, total, forma_pagamento, comanda_itens(*)')
      .eq('id', comandaId).maybeSingle()
    if (!c) return
    const dados = {
      numeroMesa: c.numero_mesa, rotulo: rotuloComanda(c),
      itens: c.comanda_itens ?? [],
      subtotal: Number(c.subtotal || 0), taxa: Number(c.taxa_servico || 0), total: Number(c.total || 0),
      formaPagamento: c.forma_pagamento || '', pagamentos: [], empresa,
    }
    await imprimirContaSeMesa(dados, empresa?.nome)
  }

  async function imprimirPreContaMesa(c) {
    const itens = Array.isArray(c.comanda_itens) ? c.comanda_itens : []
    if (!itens.length) return true   // nada a imprimir: não é falha
    const subtotal = itens.reduce((s, it) => s + Number(it.preco_unitario ?? 0) * Number(it.quantidade ?? 1), 0)
    const pct = Number(empresa?.taxa_servico_pct ?? 0)
    // Quem pediu a conta desmarcou a taxa de serviço (mig 0481): sai sem ela.
    const taxa = c.preconta_sem_taxa ? 0 : calcularTaxa(itens, pct, true)
    // O que a mesa já pagou adiantado (mig 0286): sai no papel como "FALTA",
    // senão o cliente lê o total e acha que está sendo cobrado de novo.
    const adiants = Array.isArray(c.comanda_adiantamentos) ? c.comanda_adiantamentos : []
    const adiantado = adiants.reduce((s2, a) => s2 + Number(a.valor || 0), 0)
    const dados = {
      numeroMesa: c.numero_mesa, rotulo: rotuloComanda(c),
      itens, subtotal, taxa, total: subtotal + taxa,
      adiantado, adiantamentos: adiants,
      // Pré-conta não fala em pagamento: a mesa ainda vai escolher.
      formaPagamento: '', pagamentos: [], empresa, preConta: true,
    }
    // Prazo de 10s: térmica que "está conectada" mas não responde deixava a
    // tentativa pendurada sem fim, e a vez presa neste aparelho.
    const viaBt = await Promise.race([
      viaBluetooth('conta', dados),
      new Promise(r => setTimeout(() => r(false), 10_000)),
    ])
    if (viaBt && viaBt !== 'filtrado') return true
    // Celular sem Bluetooth funcionando não tem outra saída (não há app FWC
    // nem janela do navegador aqui): avisa quem chamou que não saiu.
    if (aparelhoMovel()) return false
    imprimirHtml(montarContaPresencialHtml(dados), empresa?.nome, { origem: 'mesa', soApp: semJanelaDoNavegador(), soFrente: true })
    return true
  }

  // Recebe os DADOS da conta (não o HTML pronto): a Bluetooth monta em ESC/POS,
  // o app FWC / navegador monta em HTML. Cada um no seu formato.
  async function imprimirContaSeMesa(dados, titulo) {
    if (fwcFiltros?.mesa === false) return
    if (await viaBluetooth('conta', dados)) return
    imprimirHtml(montarContaPresencialHtml(dados), titulo, { origem: 'mesa', soApp: semJanelaDoNavegador(), soFrente: true }) // o app também filtra por origem
  }

  // Imprime a CONTA da mesa na loja (chamado quando o garçom fecha e a mesa entra em
  // "aguardando_conferencia"). Total/forma vêm do fechamento_pendente que o garçom lançou.
  function imprimirContaMesa(c) {
    // A loja desligou a conta automática (mig 0388). O botão de imprimir a
    // conta no card continua valendo — lá é alguém pedindo o papel.
    if (empresa?.imprimir_conta_mesa === false) return
    const itens = Array.isArray(c.comanda_itens) ? c.comanda_itens : []
    const subtotal = itens.reduce((s, it) => s + Number(it.preco_unitario ?? 0) * Number(it.quantidade ?? 1), 0)
    const pct = Number(empresa?.taxa_servico_pct ?? 0)
    const pend = c.fechamento_pendente || {}
    // A TAXA SAI DE QUEM FECHOU, nao de uma suposicao daqui.
    //
    // Cliente que compra PRA LEVAR nao paga taxa: o garcom desmarca a
    // caixinha no Salao e o sistema grava certo. Mas o papel saia COM a taxa,
    // porque este caminho passava `true` fixo pro calculo. Quem imprime
    // costuma ser OUTRO aparelho (o que tem a termica Bluetooth), e ele nao
    // tinha como saber da escolha - so que tinha: ela viaja em
    // `fechamento_pendente.aplicar_taxa` desde que a conta e enviada.
    //
    // Fica `true` quando o campo nao existe, que e o comportamento de sempre:
    // conta sem fechamento pendente nao teve ninguem desmarcando nada.
    const taxa = calcularTaxa(itens, pct, pend.aplicar_taxa !== false)
    const total = subtotal + taxa
    const adiants = Array.isArray(c.comanda_adiantamentos) ? c.comanda_adiantamentos : []
    const adiantado = adiants.reduce((s2, a) => s2 + Number(a.valor || 0), 0)
    const pagamentos = Array.isArray(pend.pagamentos) ? pend.pagamentos : []
    const forma = pagamentos.length > 1 ? 'Dividido' : (pagamentos[0]?.forma ?? '')
    imprimirContaSeMesa({
      numeroMesa: c.numero_mesa, rotulo: rotuloComanda(c), itens, subtotal, taxa, total,
      adiantado, adiantamentos: adiants,
      formaPagamento: forma, pagamentos, empresa,
    }, empresa?.nome)
  }

  // Impressão MANUAL da CONTA (botão no card, mesa aguardando conferência).
  // Aqui NÃO passa pelo filtro nem pela detecção do app: quem clicou quer o papel
  // agora. Vai por onde der — app FWC ou navegador. É a rede de segurança pra
  // quando a conta automática não sai e a loja fica sem saber.
  async function handleImprimirContaMesa(c) {
    const itens = Array.isArray(c.comanda_itens) ? c.comanda_itens : []
    const subtotal = itens.reduce((s, it) => s + Number(it.preco_unitario ?? 0) * Number(it.quantidade ?? 1), 0)
    const pct = Number(empresa?.taxa_servico_pct ?? 0)
    const pend = c.fechamento_pendente || {}
    // Mesma correção da conta automática: a taxa vem de quem fechou.
    const taxa = calcularTaxa(itens, pct, pend.aplicar_taxa !== false)
    const total = subtotal + taxa
    const adiants = Array.isArray(c.comanda_adiantamentos) ? c.comanda_adiantamentos : []
    const adiantado = adiants.reduce((s2, a) => s2 + Number(a.valor || 0), 0)
    const pagamentos = Array.isArray(pend.pagamentos) ? pend.pagamentos : []
    const forma = pagamentos.length > 1 ? 'Dividido' : (pagamentos[0]?.forma ?? '')
    const dados = {
      numeroMesa: c.numero_mesa, rotulo: rotuloComanda(c), itens, subtotal, taxa, total,
      adiantado, adiantamentos: adiants,
      formaPagamento: forma, pagamentos, empresa,
    }
    if (await viaBluetooth('conta', dados)) return
    imprimirHtml(montarContaPresencialHtml(dados), empresa?.nome, { origem: 'mesa' })
  }

  // Impressão MANUAL da comanda da mesa (botão no card). Imprime todos os itens
  // pelo navegador, independente do app FWC — pro caso do automático não ter saído.
  async function handleImprimirMesa(comanda) {
    const itens = Array.isArray(comanda.comanda_itens) ? comanda.comanda_itens : []
    if (!itens.length) return
    const info = await infoComandaCozinha(comanda.id)
    const dados = {
      numeroMesa: comanda.numero_mesa ?? info.numero ?? '?',
      rotulo: rotuloComanda(comanda),
      comandaId: comanda.id,
      nomeLoja: empresa?.nome,
      area: info.area, atendente: info.atendente, pessoas: info.pessoas, rodape: info.rodape,
      itens: itens.map(i => ({ nome: i.nome, quantidade: i.quantidade, preco_unitario: i.preco_unitario, observacao: i.observacao })),
    }
    if (await viaBluetooth('comanda', dados)) return
    imprimirComandaMesaApp(dados)
  }

  // Fecha a conta da mesa pelo gestor (cria a venda, baixa estoque, libera a mesa).
  // A venda da mesa nasce com o caixa de quem fecha (`vendas.caixa_id` =
  // current_caixa_id()). Sem caixa aberto ela entra com caixa NULO: o
  // faturamento conta e o dinheiro não aparece em caixa nenhum, então a gaveta
  // não fecha à noite. Desde 02/09/2026 o ADM lança na mesa sem caixa — o que
  // torna fácil chegar até aqui sem ter aberto o dia.
  async function caixaAbertoAgora() {
    // MODO "UM DIA POR VEZ" (mig 0336): nao existe caixa pra abrir — o dia
    // existe sozinho, pela data. Exigir caixa aberto aqui travaria a mesa pra
    // sempre nessas lojas, justamente nas que nunca abriram um caixa.
    if (empresa?.caixa_por_dia) return true
    const { data: s } = await supabase.auth.getUser()
    if (!s?.user?.id) return true   // sem sessão, deixa o servidor decidir
    // Caixa é da LOJA, não de quem está logado (mig 0287).
    const { data } = await supabase.rpc('caixa_aberto_da_loja')
    return !!data
  }

  async function handleFecharConta({ comanda, forma, aplicarTaxa, total }) {
    if (!(await caixaAbertoAgora())) {
      alert('⚠️ Abra o caixa (menu 💵 Caixa) pra receber esta conta.\n\nSem caixa aberto a venda entra sem caixa e a gaveta não fecha no fim da noite.')
      return
    }
    // Quem fechou, pro ranking do salão (mig 0187). Antes do RPC: ele mexe em
    // status/total e não encosta nestes campos.
    if (!comanda.fechada_por) {
      const { data: s } = await supabase.auth.getUser()
      if (s?.user?.id) {
        await supabase.from('comandas')
          .update({ fechada_por: s.user.id, fechada_por_em: new Date().toISOString() })
          .eq('id', comanda.id)
      }
    }
    const { error } = await supabase.rpc('fechar_conta_presencial', {
      p_comanda_id: comanda.id,
      // Sem valor: quem reconta a mesa e fecha o número é o servidor (mig 0144).
      p_pagamentos: [{ forma, valor: null }],
      p_aplicar_taxa: aplicarTaxa,
    })
    if (error) { alert(recadoDeErro(error, 'fechar a conta')); return }
    comandaEscritaRef.current = Date.now()
    // Imprime a conta automaticamente ao fechar.
    try {
      const itens = Array.isArray(comanda.comanda_itens) ? comanda.comanda_itens : []
      const subtotal = itens.reduce((s, it) => s + Number(it.preco_unitario ?? 0) * Number(it.quantidade ?? 1), 0)
      imprimirContaSeMesa({
        numeroMesa: comanda.numero_mesa, rotulo: rotuloComanda(comanda),
        itens, subtotal, taxa: Math.max(0, total - subtotal), total,
        formaPagamento: forma, empresa,
      })
    } catch { /* best-effort */ }
    setComandaFechando(null)
    setComandas(cs => cs.filter(c => c.id !== comanda.id))
    // G3 — mostra na coluna "Concluídos hoje" na hora (o reload confirma depois)
    setMesasFechadasHoje(prev => [
      { id: comanda.id, numero_mesa: comanda.numero_mesa, tipo: comanda.tipo, nome_cliente: comanda.nome_cliente, total, forma_pagamento: forma, fechada_at: new Date().toISOString() },
      ...prev.filter(m => m.id !== comanda.id),
    ])
  }

  // ADM tira (ou volta) os 10% de uma mesa que o garçom já fechou, ANTES de liberar
  // (cliente decidiu não pagar a taxa). Recalcula os pagamentos pro novo total,
  // salva no fechamento_pendente e reimprime a conta já com/sem os 10%.
  async function handleAjustarTaxaMesa(comanda, aplicar) {
    const itens = Array.isArray(comanda.comanda_itens) ? comanda.comanda_itens : []
    const subtotal = itens.reduce((s, it) => s + Number(it.preco_unitario ?? 0) * Number(it.quantidade ?? 1), 0)
    // ?? 0 e não ?? 10: chutar 10% quando a config da loja não veio já inventou taxa
    // de serviço numa loja que cobra 0% e travou a mesa na hora de liberar (mig 0144).
    const pct = Number(empresa?.taxa_servico_pct ?? 0)
    const taxa = calcularTaxa(itens, pct, aplicar)
    const novoTotal = Math.round((subtotal + taxa) * 100) / 100
    const pend = comanda.fechamento_pendente || {}
    const pagsAntigos = Array.isArray(pend.pagamentos) ? pend.pagamentos : []
    const totalAntigo = pagsAntigos.reduce((s, p) => s + Number(p.valor || 0), 0) || novoTotal
    // Reescala os pagamentos pro novo total (mantém a forma; no dividido, proporcional).
    let novos
    if (pagsAntigos.length <= 1) {
      novos = [{ forma: pagsAntigos[0]?.forma ?? 'dinheiro', valor: novoTotal }]
    } else {
      let acc = 0
      novos = pagsAntigos.map((p, i) => {
        if (i === pagsAntigos.length - 1) return { forma: p.forma, valor: Math.round((novoTotal - acc) * 100) / 100 }
        const v = Math.round(Number(p.valor || 0) * novoTotal / totalAntigo * 100) / 100
        acc += v
        return { forma: p.forma, valor: v }
      })
    }
    const novoPend = { ...pend, pagamentos: novos, aplicar_taxa: aplicar }
    const { error } = await supabase.from('comandas').update({ fechamento_pendente: novoPend }).eq('id', comanda.id)
    if (error) { alert(recadoDeErro(error, 'ajustar a taxa')); return }
    setComandas(cs => cs.map(c => c.id === comanda.id ? { ...c, fechamento_pendente: novoPend } : c))
    // reimprime a conta com o novo valor
    const forma = novos.length > 1 ? 'Dividido' : (novos[0]?.forma ?? '')
    imprimirContaSeMesa({
      numeroMesa: comanda.numero_mesa, rotulo: rotuloComanda(comanda), itens, subtotal, taxa, total: novoTotal, formaPagamento: forma, pagamentos: novos, empresa,
    }, empresa?.nome)
  }

  // ADM confere e libera uma mesa que o garçom já fechou (aguardando_conferencia),
  // usando o pagamento que o garçom lançou. Sem pagamento salvo, abre o modal.
  async function handleConfirmarLiberarMesa(comanda) {
    const pend = comanda.fechamento_pendente || {}
    if (!Array.isArray(pend.pagamentos) || !pend.pagamentos.length) {
      setComandaFechando(comanda); return
    }
    // Liberar a mesa azul é o que cria a venda do que o garçom já recebeu.
    if (!(await caixaAbertoAgora())) {
      alert('⚠️ Abra o caixa (menu 💵 Caixa) pra liberar esta mesa.\n\nÉ agora que a venda é criada — sem caixa aberto ela entra sem caixa e a gaveta não fecha no fim da noite.')
      return
    }
    const total = (comanda.comanda_itens ?? []).reduce((s, it) => s + Number(it.preco_unitario ?? 0) * Number(it.quantidade ?? 1), 0)
    // Pagamento único: manda SEM valor pro servidor recontar a mesa na hora. Era aqui
    // que a mesa travava com "a soma dos pagamentos não confere com o total" quando o
    // valor guardado pelo garçom tinha ficado velho (mig 0144).
    const pags = pend.pagamentos.length === 1 ? [{ ...pend.pagamentos[0], valor: null }] : pend.pagamentos
    const { error } = await supabase.rpc('fechar_conta_presencial', {
      p_comanda_id: comanda.id,
      p_pagamentos: pags,
      p_aplicar_taxa: pend.aplicar_taxa ?? true,
      p_cliente_id: pend.cliente_id ?? null,
      // A gorjeta que o garçom marcou ao receber. Sem mandar, o banco via
      // "pagamento maior que a conta" e derrubava a liberação (o Salão já mandava).
      p_gorjeta: Number(pend.gorjeta || 0),
    })
    if (error) { alert(recadoDeErro(error, 'liberar a mesa')); return }
    comandaEscritaRef.current = Date.now()
    setComandas(cs => cs.filter(c => c.id !== comanda.id))
    setMesasFechadasHoje(prev => [
      { id: comanda.id, numero_mesa: comanda.numero_mesa, tipo: comanda.tipo, nome_cliente: comanda.nome_cliente, total, forma_pagamento: (pend.pagamentos[0]?.forma ?? 'dinheiro'), fechada_at: new Date().toISOString() },
      ...prev.filter(m => m.id !== comanda.id),
    ])
  }

  // ── Realtime subscription + polling de segurança + visibilidade ──
  useEffect(() => {
    if (!empresa) return
    carregarPedidos()

    // Bug 2 — reconexão: ao reconectar (status SUBSCRIBED) recarrega os pedidos
    const channel = supabase
      .channel(`painel_pedidos_${empresa.id}`)
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'pedidos_delivery',
          filter: `empresa_id=eq.${empresa.id}`,
        },
        (payload) => {
          if (payload.eventType === 'INSERT') {
            const novo = payload.new
            // Só adiciona ao painel se não for finalizado E não for aguardando pagamento PIX
            if (!STATUS_FINALIZADOS.has(novo.status) && novo.status !== 'aguardando_pagamento') {
              setPedidos(prev => [...prev, novo])
              // Agendado pra depois entra calado: vai pra aba Agendados e só
              // toca/imprime perto da hora (ver o efeito de liberação).
              const guardado = ehAgendadoPendente(novo)
              if (guardado) agendadosPendentesRef.current.add(novo.id)
              // Imprime pedido novo (aguardando) OU venda de balcão (já confirmada).
              // Se o app Impressora FWC está imprimindo, o navegador não imprime (evita 2 vias).
              // Pedido do WhatsApp lançado JÁ confirmado (montado no chat do
              // gestor) imprime igual à venda de balcão — antes ele era balcão.
              if (!guardado && deveAutoImprimir() && !fwcImprimeRef.current && (novo.status === 'aguardando' || novo.origem === 'balcao'
                  || (novo.origem === 'whatsapp' && novo.status === 'confirmado'))) {
                autoImprimirPedido(novo)
              }
              if (!guardado && novo.status === 'aguardando') {
                iniciarLoopSom()
              }
            }
          } else if (payload.eventType === 'UPDATE') {
            const { new: novo } = payload
            // 2ª via pedida de outro aparelho: só quem tem a térmica Bluetooth imprime.
            if (novo.reimpressao_pedida_em) {
              const quando = new Date(novo.reimpressao_pedida_em).getTime()
              if (Number.isFinite(quando) && quando >= abertoEmRef.current
                  && reimpressaoPedidoFeitaRef.current.get(novo.id) !== quando) {
                reimpressaoPedidoFeitaRef.current.set(novo.id, quando)
                import('../utils/imprimirBluetooth').then(async mod => {
                  if (!(mod.estaConectada() || await mod.reconectarSilencioso())) return
                  await mod.imprimirPedidoCelular(novo, empresa)
                }).catch(() => { /* sem térmica aqui ou falhou: sem alarme */ })
              }
            }
            if (STATUS_FINALIZADOS.has(novo.status)) {
              // Pedido finalizado — remove do painel
              setPedidos(prev => prev.filter(p => p.id !== novo.id))
              // PIX que venceu entra em Cancelados na hora, sem atualizar a tela.
              if (ehPixNaoPago(novo)) carregarConcluidosHoje()
            } else if (novo.status !== 'aguardando_pagamento') {
              setPedidos(prev => {
                const jaEstaNopainel = prev.some(p => p.id === novo.id)
                if (!jaEstaNopainel) {
                  // Pedido chegou ao painel agora (ex: PIX confirmado)
                  const guardado = ehAgendadoPendente(novo)
                  if (guardado) agendadosPendentesRef.current.add(novo.id)
                  if (!guardado && novo.status === 'aguardando') {
                    iniciarLoopSom()
                    if (deveAutoImprimir() && !fwcImprimeRef.current) autoImprimirPedido(novo)
                  }
                  return [...prev, novo]
                }
                // O ACEITE É O QUE MANDA O PAPEL (31/10/2026, Marajó)
                //
                // Desde 26/10 o pedido 'aguardando' não imprime (se a loja pode
                // recusar, a cozinha não começa). Só que quem imprimia NO ACEITE
                // era o app Impressora FWC — o caminho do celular (Bluetooth) e do
                // navegador só olhava o pedido nascendo, então o aceite, manual ou
                // automático, nunca virava papel e o dono imprimia no botão. A vez é
                // do pedido (reservar_impressao), então repetir aqui não duplica.
                const antes = prev.find(p => p.id === novo.id)
                if (antes?.status === 'aguardando' && novo.status === 'confirmado'
                    && !ehAgendadoPendente(novo)
                    && deveAutoImprimir() && !fwcImprimeRef.current) {
                  autoImprimirPedido({ ...antes, ...novo })
                }
                // Atualiza card existente
                return prev.map(p => p.id === novo.id ? { ...p, ...novo } : p)
              })
            }
          } else if (payload.eventType === 'DELETE') {
            setPedidos(prev => prev.filter(p => p.id !== payload.old.id))
          }
        }
      )
      .subscribe((status) => {
        // Bug 2 — reconexão: recarrega pedidos ao (re)conectar o canal
        if (status === 'SUBSCRIBED') {
          carregarPedidos()
        }
      })

    // Bug 2 — polling de segurança: garante atualização a cada 30s
    // mesmo que o Realtime esteja caído
    const pollingId = setInterval(carregarPedidos, 30_000)

    // Bug 2 — visibilidade: recarrega ao voltar para a aba
    function handleVisibilityChange() {
      if (document.visibilityState === 'visible') {
        carregarPedidos()
      }
    }
    document.addEventListener('visibilitychange', handleVisibilityChange)

    return () => {
      channel.unsubscribe()
      clearInterval(pollingId)
      document.removeEventListener('visibilitychange', handleVisibilityChange)
      // Bug 1 — cleanup: para o loop de som ao desmontar o componente
      pararLoopSom()
    }
  }, [empresa, carregarPedidos]) // eslint-disable-line react-hooks/exhaustive-deps

  // ── Auto-conclusão de pedidos parados em "saiu para entrega" ──
  // Verifica a cada minuto se algum pedido saiu para entrega há mais
  // de 6h sem ter o código confirmado e o conclui automaticamente.
  // Fallback de referência: saiu_entrega_at → updated_at → created_at
  // (pedidos antigos não têm saiu_entrega_at preenchido).
  useEffect(() => {
    function verificarParados() {
      const agora = Date.now()
      pedidos.forEach(p => {
        if (p.status !== 'saiu_entrega') return
        // iFood NUNCA se conclui sozinho — quem diz se foi entregue ou
        // cancelado é o iFood, pelo evento ou pela conferência. O cron do
        // servidor já pensava assim (`origem <> 'ifood'`); aqui tinha ficado
        // de fora, e era isso que ia virar venda três pedidos CANCELADOS do
        // Braseiro que passaram a noite em rota (14/10/2026).
        if (p.origem === 'ifood') return
        const ref = p.saiu_entrega_at ?? p.updated_at ?? p.created_at
        if (!ref) return
        if (agora - new Date(ref).getTime() >= AUTO_CONCLUIR_ENTREGA_MS) {
          // Conclui automaticamente — remove do painel e marca entregue no banco.
          setPedidos(prev => prev.filter(x => x.id !== p.id))
          supabase
            .from('pedidos_delivery')
            .update({ status: 'entregue' })
            .eq('id', p.id)
            .eq('status', 'saiu_entrega') // guarda: só conclui se ainda estiver saindo
            .then(() => {})
        }
      })
    }
    verificarParados()
    const id = setInterval(verificarParados, 60_000)
    return () => clearInterval(id)
  }, [pedidos])

  // ── Handlers ──────────────────────────────────────────────
  async function notificarCliente(pedidoId, novoStatus) {
    try {
      const { data: { session } } = await supabase.auth.getSession()
      fetch(`${SUPABASE_URL}/functions/v1/whatsapp-pedido-notify`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${session?.access_token ?? SUPABASE_ANON_KEY}`,
        },
        body: JSON.stringify({ pedido_id: pedidoId, novo_status: novoStatus }),
      })
    } catch {
      // silencioso — notificação é best-effort
    }
  }

  // A devolução de status pro iFood é feita por trigger no banco
  // (notify_ifood_status, migração 0070) — cobre gestor, entregador e
  // auto-conclusão sem o front precisar chamar a edge function.

  // Gestor atrela um entregador ao pedido (ex.: iFood despachado sem motoboy).
  // Só seta o entregador_id — o pedido passa a aparecer no app daquele motoboy.
  async function handleAtribuirEntregador(id, entregadorId) {
    const patch = p => p.id === id ? { ...p, entregador_id: entregadorId } : p
    setPedidos(prev => prev.map(patch))
    setConcluidosHoje(prev => prev.map(patch)) // pedidos concluídos também podem ser reatribuídos
    await supabase.from('pedidos_delivery').update({ entregador_id: entregadorId }).eq('id', id)
  }

  async function handleAvancar(id, novoStatus, extra = {}, pedidoDado = null) {
    // Trava da RETIRADA: não conclui ('entregue') sem o cliente informar o código
    // de retirada. Igual ao motoboy na entrega. Abre o mini-modal do código.
    if (novoStatus === 'entregue' && !extra.__codigoOk) {
      const pAtual = pedidos.find(x => x.id === id)
      const ehRet = pAtual && (pAtual.tipo_entrega || 'entrega') === 'retirada'
      // Retirada do iFood também pede o código: ela não tem o nosso `codigo_entrega`, e por
      // isso concluía direto no painel enquanto o iFood nunca recebia a validação (foi o
      // pedido 5510 do Zebu, concluído pelo próprio cliente no app). Se o iFood JÁ concluiu
      // sozinho, não há o que validar e não trava a loja.
      const ifoodJaConcluiu = pAtual && ['CON', 'CONCLUDED'].includes(String(pAtual.ifood_status ?? '').toUpperCase())
      // Se o iFood já marcou "exige código" (ifood_requer_codigo), o próprio cartão pede o código
      // antes de chegar aqui — abrir a janela de novo pediria o código duas vezes.
      const retiradaIfood = ehRet && pAtual.origem === 'ifood' && !ifoodJaConcluiu && !pAtual.ifood_requer_codigo
      if (ehRet && (pAtual.codigo_entrega || retiradaIfood)) { setModalCodRetirada(pAtual); return }
    }

    const { __codigoOk, ...extraLimpo } = extra
    const update = { status: novoStatus, ...extraLimpo }

    // Gera código de confirmação de 4 dígitos ao despachar (SÓ entrega). Retirada
    // mantém o código que já veio (ex.: o código de retirada do iFood) — não regera.
    //
    // Só gera se a loja usa código. Esta tela gerava sempre, ignorando o ajuste:
    // desligado, o código continuava nascendo aqui e a confirmação — que só olha
    // se o pedido TEM código — seguia exigindo. Era por isso que desligar não
    // fazia efeito nenhum.
    if (novoStatus === 'saiu_entrega') {
      const pAtual = pedidos.find(x => x.id === id)
      const ehRet = pAtual && (pAtual.tipo_entrega || 'entrega') === 'retirada'
      const cod = ehRet ? null : novoCodigoEntrega(await exigeCodigoEntrega())
      if (cod) update.codigo_entrega = cod
      // Marca quando saiu para entrega — usado pelo auto-conclusão de 6h.
      update.saiu_entrega_at = new Date().toISOString()
    }

    // Aceitou aqui: é este o momento do papel (ver o comentário no realtime).
    // A tela é atualizada antes do aviso do banco chegar, então o gancho do
    // realtime não enxerga a mudança 'aguardando' → 'confirmado' feita por este
    // aparelho; quem imprime neste caso é esta linha.
    //
    // ACEITE AUTOMÁTICO (06/11/2026, Marajó #586/#589): o aceite sai de dentro do
    // aviso do tempo real, no mesmo instante em que o pedido nasce — e o `pedidos`
    // desta função ainda não tem o pedido novo. `aceitouAgora` ficava vazio, o
    // papel não saía aqui, e o aviso do banco chegava depois com a tela já
    // 'confirmado' (a atualização otimista abaixo) — ninguém imprimia. Era o
    // "aceita e não imprime" desde que o pedido aguardando parou de imprimir.
    // Quem aceita automático passa o pedido de mão.
    const aceitouAgora = novoStatus === 'confirmado'
      ? (pedidos.find(x => x.id === id && x.status === 'aguardando')
          || (pedidoDado && pedidoDado.id === id && pedidoDado.status === 'aguardando' ? pedidoDado : null))
      : null

    // Atualização otimista — resposta imediata sem esperar Realtime
    if (STATUS_FINALIZADOS.has(novoStatus)) {
      setPedidos(prev => prev.filter(p => p.id !== id))
    } else {
      setPedidos(prev => prev.map(p => p.id === id ? { ...p, ...update } : p))
    }

    // No aceite só grava se o pedido AINDA espera: outro aparelho pode ter
    // aceitado ou o prazo pode ter cancelado (e estornado) nesse meio tempo.
    let gravacao = supabase.from('pedidos_delivery').update(update).eq('id', id)
    if (aceitouAgora) gravacao = gravacao.eq('status', 'aguardando').select('id')
    const { data: gravados, error: erroAvanco } = await gravacao

    if (aceitouAgora && (erroAvanco || !gravados?.length)) {
      carregarPedidos()
      return !erroAvanco
    }

    if (!erroAvanco && aceitouAgora && !ehAgendadoPendente(aceitouAgora)
        && deveAutoImprimir() && !fwcImprimeRef.current) {
      autoImprimirPedido({ ...aceitouAgora, ...update })
    }

    // Pedido concluído → recarrega a coluna "Concluídos hoje"
    if (novoStatus === 'entregue') carregarConcluidosHoje()

    notificarCliente(id, novoStatus)
  }

  // PIX não pago: a loja falou com o cliente e vai cobrar na entrega.
  const [reativando, setReativando] = useState(false)
  async function reativarPedido(p, forma, rotulo) {
    if (reativando) return
    if (!window.confirm(`Reativar o pedido de ${p.cliente_nome || "cliente"} e cobrar ${fmt(p.total)} na entrega (${rotulo})?`)) return
    setReativando(true)
    const { error } = await supabase.rpc("reativar_pix_nao_pago", { p_pedido: p.id, p_forma: forma })
    if (error) { setReativando(false); window.alert(error.message); return }
    const { data: novo } = await supabase.from("pedidos_delivery").select("*").eq("id", p.id).single()
    setReativando(false)
    setPedidoDetalhe(null)
    await Promise.all([carregarPedidos(), carregarConcluidosHoje()])
    if (novo && deveAutoImprimir() && !fwcImprimeRef.current) autoImprimirPedido(novo)
  }

  // Voltar um passo (avançou errado / quer trocar) — correção interna, NÃO avisa
  // o cliente. Ao cancelar o despacho, limpa o código e a hora de saída.
  async function handleVoltar(id, novoStatus) {
    const update = { status: novoStatus }
    if (novoStatus === 'pronto') { update.codigo_entrega = null; update.saiu_entrega_at = null }
    setPedidos(prev => prev.map(p => p.id === id ? { ...p, ...update } : p))
    await supabase.from('pedidos_delivery').update(update).eq('id', id)
  }

  async function handleConfirmar(id, minutos = null, pedidoDado = null) {
    const extra = {}
    if (minutos) {
      extra.tempo_preparo_min = minutos
      extra.pronto_previsto_at = new Date(Date.now() + minutos * 60000).toISOString()
    }
    return handleAvancar(id, 'confirmado', extra, pedidoDado)
  }

  async function handleConfirmarRecusa(id, motivo) {
    setPedidos(prev => prev.filter(p => p.id !== id))
    setPedidoRecusando(null)

    // Se o pedido foi pago via PIX, aciona reembolso automático via Edge Function
    const pedido = pedidos.find(p => p.id === id)
    if (pedido?.mp_payment_id) {
      const { data: { session } } = await supabase.auth.getSession()
      await fetch(`${SUPABASE_URL}/functions/v1/refund-pix`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${session?.access_token ?? ''}`,
        },
        body: JSON.stringify({ order_id: id, motivo }),
      })
    } else {
      await supabase
        .from('pedidos_delivery')
        .update({ status: 'cancelado', motivo_cancelamento: motivo })
        .eq('id', id)
    }

    carregarConcluidosHoje()
    notificarCliente(id, 'cancelado')
  }

  async function handleExpirado(id) {
    // Confere no banco antes de cancelar: tela que dormiu acorda com a lista
    // velha, e o estorno do PIX não pergunta se o pedido já foi aceito.
    const { data: pedido } = await supabase
      .from('pedidos_delivery')
      .select('status, created_at, agendado_para, aguardando_desde, mp_payment_id, mp_payment_status, pix_status')
      .eq('id', id)
      .maybeSingle()
    if (pedido?.status !== 'aguardando' || pagoOnline(pedido) || getTempoRestante(inicioDoAceite(pedido), null) > 0) {
      carregarPedidos()
      return
    }
    setPedidos(prev => prev.filter(p => p.id !== id))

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
      await supabase
        .from('pedidos_delivery')
        .update({ status: 'cancelado', motivo_cancelamento: 'Tempo de aceite esgotado' })
        .eq('id', id)
        .eq('status', 'aguardando')
    }

    carregarConcluidosHoje()
    notificarCliente(id, 'cancelado')
  }

  async function handleEnviarMensagem(pedido, texto) {
    try {
      const { data: { session } } = await supabase.auth.getSession()
      const res = await fetch(`${SUPABASE_URL}/functions/v1/whatsapp-connect`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${session?.access_token ?? SUPABASE_ANON_KEY}`,
        },
        body: JSON.stringify({
          action: 'send_message',
          phone: pedido.cliente_telefone,
          text: texto,
        }),
      })
      const data = await res.json()
      return data.ok === true
    } catch {
      return false
    }
  }

  async function handleToggleLoja() {
    if (!empresa || togglingLoja) return
    const tentandoAbrir = !lojaAberta
    // Bloqueia abertura manual fora do horário
    if (tentandoAbrir && !lojaAbertaPorHorario(empresa, excecoesLoja)) {
      setAvisoHorario(`Horário de funcionamento: ${horarioHojeTexto(empresa, excecoesLoja)}. Ajuste em Minha Loja para abrir fora do horário.`)
      setTimeout(() => setAvisoHorario(null), 5000)
      return
    }
    setTogglingLoja(true)
    // Fechar na mão fica marcado como manual: assim o auto-reabre pelo horário
    // não passa por cima da decisão de quem está na loja.
    const { error } = await supabase
      .from('empresas')
      .update({
        delivery_ativo: tentandoAbrir,
        delivery_fechado_por: tentandoAbrir ? null : 'manual',
      })
      .eq('id', empresa.id)
    if (!error) setLojaAberta(tentandoAbrir)
    setTogglingLoja(false)
  }

  // ── Loading inicial (sem empresa ainda) ───────────────────
  if (!empresa) {
    return (
      <div className="pp-loading">
        <div className="pp-spinner" aria-hidden="true" />
        <span className="pp-loading-text">Carregando painel...</span>
      </div>
    )
  }

  const buscaCat = buscaCatalogo.trim().toLowerCase()
  const bateProduto = (p) => !!p.nome?.toLowerCase().includes(buscaCat)
  // Grupos/opções que interessam pra busca atual. Se o próprio produto bate (ou
  // não há busca), mostra o cardápio inteiro dele; senão só o que casou — assim
  // procurar "camarão" não devolve as 38 opções do grupo junto.
  const gruposDaBusca = (produtoId, produtoBate) => {
    const grupos = complementosPorProduto[produtoId] ?? []
    if (!buscaCat || produtoBate) return grupos
    const out = []
    for (const g of grupos) {
      if (g.nome?.toLowerCase().includes(buscaCat)) { out.push(g); continue }
      const opcoes = (g.opcoes ?? []).filter(o => o.nome?.toLowerCase().includes(buscaCat))
      if (opcoes.length) out.push({ ...g, opcoes, totalOpcoes: (g.opcoes ?? []).length })
    }
    return out
  }

  // Catálogo agrupado por categoria — a lista corrida misturava açaí com
  // acompanhamento e cobertura, e achar o item pra pausar virava caça ao tesouro
  // numa loja com 200 produtos.
  const catalogoPorCategoria = (lista) => {
    const grupos = new Map()
    for (const p of lista) {
      const cat = (p.categoria || '').trim() || 'Sem categoria'
      if (!grupos.has(cat)) grupos.set(cat, [])
      grupos.get(cat).push(p)
    }
    const posicao = (cat) => (
      cat === 'Sem categoria' ? Number.MAX_SAFE_INTEGER
        : (ordemCategorias[cat] ?? Number.MAX_SAFE_INTEGER - 1)
    )
    return [...grupos.entries()]
      .map(([categoria, itens]) => ({ categoria, itens }))
      .sort((a, b) => (posicao(a.categoria) - posicao(b.categoria)) || a.categoria.localeCompare(b.categoria, 'pt-BR'))
  }

  const catalogoFiltrado = catalogo.filter(p => {
    if (!buscaCat) return true
    if (bateProduto(p)) return true
    // casa também se algum complemento do produto bate na busca
    return gruposDaBusca(p.id, false).length > 0
  })

  // Agrupa as mensagens em conversas (canal + cliente)
  const threadsDoDia = montarThreads(chatMsgs)
    // Conversa de WhatsApp só entra na caixa se a LOJA tiver falado nela (ver a
    // carga acima). Vale também pro que chega em tempo real: sem isto, cada
    // "bom dia" de cliente reabria a enxurrada na tela.
    .filter(t => t.canal !== 'whatsapp' || t.msgs.some(m => m.remetente === 'loja'))
  // A campainha conta o DIA — não o que a busca trouxe do passado.
  const chatNaoLidas = threadsDoDia.reduce((s, t) => s + t.unread, 0)

  // Buscando: a lista passa a ser o que casa com o termo, juntando o dia de
  // hoje com o que veio do banco (mesma conversa, mensagens dos dois lados
  // num thread só). Fora da busca, é a caixa de sempre.
  const buscaChatT = buscaChat.trim()
  const chatThreads = (() => {
    if (!buscaChatT) return ordenarThreads(threadsDoDia)
    const jaTem = new Set(chatMsgs.map(m => m.id))
    const todas = [...chatMsgs, ...chatMsgsBusca.filter(m => !jaTem.has(m.id))]
      .sort((x, y) => new Date(x.created_at) - new Date(y.created_at))
    const termo = buscaChatT.toLowerCase()
    const dig = buscaChatT.replace(/\D/g, '')
    return ordenarThreads(montarThreads(todas).filter(t => (
      (dig.length >= 3 && String(t.cliente_ref || '').replace(/\D/g, '').includes(dig)) ||
      (!!t.cliente_nome && t.cliente_nome.toLowerCase().includes(termo))
    )))
  })()
  const threadAberta = chatThreads.find(t => t.key === chatAberto)
  // No PC a escolha de sabor mora na coluna da sacola, não por cima da tela —
  // a conversa tem que continuar legível enquanto se monta o item. No celular
  // não existe coluna: lá é popup mesmo.
  const seletorNaColuna = telaGrande && painelDireito === 'chat' && !!threadAberta && sacolaLateral
  // Escolhendo sabor é montagem de item: a aba de fechamento não tem o que
  // fazer na frente. Voltar sozinho evita o clique "por que sumiu?".
  const abaEfetivaSacola = produtoCompChat ? 'itens' : abaSacola
  const totalSacolaChat = sacolaChat.reduce((s, i) => s + Number(i.preco) * Number(i.qtd), 0)
  const CANAL_LABEL = { app: 'App', lojaonline: 'Loja online', whatsapp: 'WhatsApp' }

  // Busca de pedido: casa nº do pedido, código iFood, id, nome ou telefone.
  const buscaQ = buscaPedido.trim().toLowerCase()
  function pedidoCasaBusca(p) {
    if (!buscaQ) return true
    const alvos = [
      p.numero_pedido, p.ifood_display_id, p.id, p.cliente_nome, p.cliente_telefone,
      p.id ? String(p.id).slice(-4) : '',
    ]
    return alvos.some(v => v != null && String(v).toLowerCase().includes(buscaQ))
  }
  // Resultados da busca (todos os pedidos do dia, de qualquer coluna)
  const resultadosBusca = buscaQ
    ? [...pedidos, ...concluidosHoje, ...canceladosHoje].filter(pedidoCasaBusca)
    : []

  // Filtro por origem (WhatsApp / App / iFood / Balcão / Cardápio / Mesa). null = todas.
  const isMesaFiltro = filtroOrigem === 'mesa'
  const passaOrigem = (p) => !filtroOrigem || (p?.origem || 'cardapio') === filtroOrigem
  const contaOrigem = (o) => [...pedidos, ...concluidosHoje, ...canceladosHoje].filter(p => (p?.origem || 'cardapio') === o).length
  // Filtro "Mesa": mostra só as comandas/mesas e esconde o delivery.
  // Filtro de origem de delivery: esconde as mesas. Sem filtro: mostra tudo.
  // Novo no topo: as colunas mostram o pedido mais recente em cima (ordem de chegada, de cima pra baixo).
  const pedidosTodosView    = [...(isMesaFiltro ? [] : (filtroOrigem ? pedidos.filter(passaOrigem) : pedidos))]
    .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))
  // Agendado que ainda não chegou a hora fica FORA da fila: não conta em "A
  // aceitar", não entra na cozinha e não some no meio dos pedidos de agora.
  // Ordem aqui é a da hora combinada — o próximo a sair fica em cima.
  const agendadosView = pedidosTodosView
    .filter(ehAgendadoPendente)
    .sort((a, b) => new Date(a.agendado_para) - new Date(b.agendado_para))
  const pedidosView = pedidosTodosView.filter(p => !ehAgendadoPendente(p))
  const concluidosHojeView  = isMesaFiltro ? [] : (filtroOrigem ? concluidosHoje.filter(passaOrigem)  : concluidosHoje)
  const canceladosHojeView  = isMesaFiltro ? [] : (filtroOrigem ? canceladosHoje.filter(passaOrigem)  : canceladosHoje)
  // Mesas saíram do "total de pedidos" — ficam SÓ na seção Mesas (evita duplicidade).
  // Zerando estas views, o tab "Mesas" e os cards de mesa somem sozinhos da tela principal.
  // (Reversível: antes era (!filtroOrigem || isMesaFiltro) ? mesasFechadasHoje/comandas : [].)
  const mesasFechadasHojeView = []
  const comandasView          = []
  // Quanto a cozinha tem na fila agora (item de mesa que ninguém marcou pronto).
  const itensNaCozinha = comandas.reduce((n, c) => n + (c.comanda_itens ?? [])
    .filter(i => i.status !== 'pronto' && i.status !== 'entregue' && i.setor !== 'nenhum').length, 0)

  return (
    <div className="pp-root">
      {/* Header fixo */}
      <header className="pp-header">
        <div className="pp-header-left">
          {/* Logo mark */}
          <div className="pp-logo-mark" aria-hidden="true">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
              <path d="M5 12h14M12 5l7 7-7 7"/>
            </svg>
          </div>
          <span className="pp-loja-nome">{empresa.nome || 'Gestor'}</span>
          {total > 0 && (
            <span className="pp-count-badge" aria-label={`${total} pedidos ativos`}>
              {total}
            </span>
          )}
        </div>

        <div className="pp-header-right">
          {/* Nova venda (balcão / PDV) */}
          <button
            type="button"
            className="pp-toggle-loja aberta"
            onClick={() => setVendaAberta(true)}
            title="Registrar uma venda no balcão"
            style={{ background: '#7c3aed', borderColor: '#7c3aed', color: '#fff' }}
          >
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/>
            </svg>
            <span>Vender</span>
          </button>

          {/* Alternar tema claro / escuro */}
          <button
            type="button"
            className="pp-theme-btn"
            onClick={toggleTheme}
            title={theme === 'dark' ? 'Mudar para modo claro' : 'Mudar para modo escuro'}
            aria-label={theme === 'dark' ? 'Ativar modo claro' : 'Ativar modo escuro'}
          >
            {theme === 'dark' ? (
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <circle cx="12" cy="12" r="4"/>
                <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41"/>
              </svg>
            ) : (
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M12 3a6.364 6.364 0 0 0 9 9 9 9 0 1 1-9-9Z"/>
              </svg>
            )}
          </button>

          <TrocarLoja />

          {temBackupSuperAdmin && (
            <button type="button" className="pp-back-link" title="Trocar de loja"
              style={{ background: '#f59e0b', color: '#1a1200', borderColor: '#f59e0b', fontWeight: 800 }}
              onClick={async () => {
                if (!(await voltarSuperAdmin())) return
                // Carregar /escolher-loja "do zero" passava pelo service worker velho e
                // dava ERR_FAILED (só Ctrl+Shift+R, que o ignora, abria). Solta ele e o
                // cache antes de navegar; ele se registra de novo ao carregar a tela.
                try {
                  const regs = await navigator.serviceWorker?.getRegistrations?.() ?? []
                  await Promise.all(regs.map(r => r.unregister().catch(() => false)))
                  for (const nome of await caches.keys()) await caches.delete(nome)
                } catch { /* segue mesmo assim */ }
                window.location.href = '/escolher-loja'
              }}>
              <span>Trocar de loja</span>
            </button>
          )}

          {/* Sair */}
          <button type="button" className="pp-back-link" title="Sair" onClick={logout}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/>
              <polyline points="16 17 21 12 16 7"/>
              <line x1="21" y1="12" x2="9" y2="12"/>
            </svg>
            <span>Sair</span>
          </button>

          {/* Impressão automática: se o app FWC está imprimindo, mostra isso (fim da
              confusão do "OFF" que ainda imprime). Senão, o toggle do navegador. */}
          {fwcAppImprime ? (
            <button
              type="button"
              onClick={toggleFwcPausa}
              className={`pp-toggle-loja ${fwcPausado ? 'fechada' : 'aberta'}`}
              title={fwcPausado ? 'Impressão automática PAUSADA — clique para LIGAR' : 'Impressão automática LIGADA (app FWC) — clique para PAUSAR'}
              aria-label="Ligar/pausar impressão automática"
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <polyline points="6 9 6 2 18 2 18 9"/>
                <path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/>
                <rect x="6" y="14" width="12" height="8"/>
              </svg>
              <span>{fwcPausado ? 'Impressão OFF' : 'Impressão ON'}</span>
            </button>
          ) : (
            <button
              type="button"
              className={`pp-toggle-loja ${autoImprimir ? 'aberta' : 'fechada'}`}
              onClick={toggleAutoImprimir}
              title={autoImprimir ? 'Imprimir cupom automaticamente ao chegar pedido' : 'Impressão automática desligada'}
              aria-label="Alternar impressão automática"
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <polyline points="6 9 6 2 18 2 18 9"/>
                <path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/>
                <rect x="6" y="14" width="12" height="8"/>
              </svg>
              <span>{autoImprimir ? 'Auto-imprimir ON' : 'Auto-imprimir OFF'}</span>
            </button>
          )}

          {/* Toggle aceitar pedido automático */}
          <button
            type="button"
            className={`pp-toggle-loja ${aceitarAuto ? 'aberta' : 'fechada'}`}
            onClick={toggleAceitarAuto}
            title={aceitarAuto ? 'Todo pedido novo é aceito sozinho' : 'Aceite automático desligado'}
            aria-label="Alternar aceite automático de pedidos"
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <polyline points="20 6 9 17 4 12"/>
            </svg>
            <span>{aceitarAuto ? 'Aceitar auto ON' : 'Aceitar auto OFF'}</span>
          </button>

          {/* Toggle loja */}
          {!semDelivery && (
          <div style={{ position: 'relative' }}>
            <button
              type="button"
              className={`pp-toggle-loja ${lojaAberta ? 'aberta' : 'fechada'}`}
              onClick={handleToggleLoja}
              disabled={togglingLoja}
              aria-label={lojaAberta ? 'Loja aberta — clique para fechar' : 'Loja fechada — clique para abrir'}
            >
              <span className="pp-toggle-dot" aria-hidden="true" />
              <span>{togglingLoja ? 'Aguarde...' : lojaAberta ? 'Loja aberta' : 'Loja fechada'}</span>
            </button>
            {avisoHorario && (
              <div style={{
                position: 'absolute', top: 'calc(100% + 8px)', right: 0,
                background: '#1e293b', border: '1px solid #f59e0b',
                color: '#fbbf24', borderRadius: 8, padding: '8px 12px',
                fontSize: 12, whiteSpace: 'nowrap', zIndex: 999,
                boxShadow: '0 4px 12px rgba(0,0,0,0.4)',
              }}>
                ⏰ {avisoHorario}
              </div>
            )}
          </div>
          )}
        </div>
      </header>

      {/* Aviso forte quando a loja está fechada — pedidos não entram */}
      {!lojaAberta && !semDelivery && (
        <div className="pp-loja-fechada-banner" role="alert">
          <span className="pp-lf-dot" aria-hidden="true" />
          LOJA FECHADA — novos pedidos NÃO estão entrando. Clique em “Loja fechada” no topo para abrir.
        </div>
      )}

      {/* Corpo — quadro com 4 colunas (cards compactos; clica pra ver completo) */}
      <main className="pp-body" style={{ paddingRight: 56 }}>
        {carregando ? (
          <SkeletonGrid />
        ) : (
          <>
            {/* ── Cliente quer mudar um pedido (mig 0250) ──────────────────
                No topo do quadro, antes de tudo: é a única coisa aqui que tem
                relógio correndo do outro lado — o cliente está com a tela
                aberta esperando, e em 15 minutos a solicitação vence sozinha.

                A cor é roxa e o título diz "MUDANÇA", não "pedido": se parecer
                pedido novo, a pessoa aceita no automático — e isto pode ser um
                pedido que já está na garupa da moto. */}
            {alteracoes.map(alt => {
              const ped = [...pedidos, ...concluidosHoje].find(p => p.id === alt.pedido_id)
              const linhas = diffDeItens(alt.itens_antes, alt.itens_depois)
              const dif = Number(alt.total_depois) - Number(alt.total_antes)
              return (
                <div key={alt.id} style={{
                  marginBottom: 12, padding: '14px 16px', borderRadius: 12,
                  border: '2px solid #7c3aed', background: 'rgba(124,58,237,.12)',
                }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 8 }}>
                    <span style={{ fontSize: 14.5, fontWeight: 900, color: '#a78bfa' }}>
                      ✏️ MUDANÇA NO PEDIDO #{ped?.numero_pedido ?? '—'}
                    </span>
                    <span style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>
                      {ped?.cliente_nome ?? 'Cliente'}
                    </span>
                    {/* O que a pessoa precisa pra decidir "dá tempo?": em que pé
                        está o pedido e se já tem entregador com ele. */}
                    <span className="badge badge-neutral" style={{ fontSize: 11 }}>
                      {ped?.status === 'saiu_entrega' ? '⚠️ já saiu pra entrega'
                        : ped?.entregador_id ? '⚠️ já tem entregador'
                        : ped?.status === 'pronto' ? 'já está pronto'
                        : ped?.status === 'em_preparo' ? 'em preparo'
                        : 'aceito'}
                    </span>
                  </div>

                  <div style={{ fontSize: 14, lineHeight: 1.7, marginBottom: 8 }}>
                    {linhas.length === 0
                      ? <span style={{ color: 'var(--text-muted)' }}>Sem mudança nos itens.</span>
                      : linhas.map((l, i) => (
                          <div key={i} style={{ color: l.tipo === 'entrou' ? '#22c55e' : '#f87171', fontWeight: 700 }}>
                            {l.tipo === 'entrou' ? '+' : '−'}{l.qtd} {l.nome}
                          </div>
                        ))}
                  </div>

                  <div style={{ fontSize: 13.5, marginBottom: 10 }}>
                    Total: R$ {Number(alt.total_antes).toFixed(2).replace('.', ',')} →{' '}
                    <strong>R$ {Number(alt.total_depois).toFixed(2).replace('.', ',')}</strong>
                    {/* O total pode CAIR somando item: 9 + 1 = 10 entra na faixa
                        de atacado. Sem esta linha parece erro do sistema. */}
                    <span style={{ color: dif >= 0 ? '#22c55e' : '#fbbf24', fontWeight: 700 }}>
                      {' '}({dif >= 0 ? '+' : '−'}R$ {Math.abs(dif).toFixed(2).replace('.', ',')}
                      {dif < 0 ? ' — caiu na faixa de atacado' : ''})
                    </span>
                  </div>

                  {/* Pagou online e vai baratear: aceitar SAI DINHEIRO da conta
                      da loja. Ela precisa saber disso ANTES de clicar, não
                      depois pelo extrato. */}
                  {dif < 0 && (ped?.mp_payment_status === 'approved' || ped?.pix_status === 'pago') && (
                    <div style={{
                      fontSize: 12.5, lineHeight: 1.5, marginBottom: 10, padding: '8px 10px',
                      borderRadius: 8, background: 'rgba(251,191,36,.14)',
                      border: '1px solid rgba(251,191,36,.5)', color: '#fbbf24',
                    }}>
                      ⚠️ Ele já pagou pelo PIX online. Aceitando, o sistema
                      devolve <strong>R$ {Math.abs(dif).toFixed(2).replace('.', ',')}</strong> pra
                      ele automaticamente.
                    </div>
                  )}

                  {/* Encareceu e a diferença JÁ ESTÁ PAGA (mig 0252): esta
                      mudança só chegou aqui porque o PIX caiu — antes disso ela
                      nem aparece. Dizer isso evita a loja cobrar de novo na
                      porta um dinheiro que já entrou. */}
                  {dif > 0 && Number(alt.valor_a_pagar) > 0 && (
                    <div style={{
                      fontSize: 12.5, lineHeight: 1.5, marginBottom: 10, padding: '8px 10px',
                      borderRadius: 8, background: 'rgba(34,197,94,.14)',
                      border: '1px solid rgba(34,197,94,.5)', color: '#4ade80',
                    }}>
                      ✅ Ele <strong>já pagou</strong> os R$ {Number(alt.valor_a_pagar).toFixed(2).replace('.', ',')} da
                      diferença pelo PIX. Não cobre de novo na entrega.
                    </div>
                  )}

                  {/* Encareceu num pedido que se paga na ENTREGA: aí sim o
                      motoboy recebe o valor novo. */}
                  {dif > 0 && !(Number(alt.valor_a_pagar) > 0) && (
                    <div style={{
                      fontSize: 12.5, lineHeight: 1.5, marginBottom: 10, padding: '8px 10px',
                      borderRadius: 8, background: 'rgba(251,191,36,.14)',
                      border: '1px solid rgba(251,191,36,.5)', color: '#fbbf24',
                    }}>
                      ⚠️ Cobre <strong>R$ {Number(alt.total_depois).toFixed(2).replace('.', ',')}</strong> na
                      entrega — o valor novo, não o antigo.
                    </div>
                  )}

                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                    <button type="button" disabled={decidindoAlt === alt.id}
                      onClick={() => decidirAlteracao(alt, true)}
                      style={{
                        flex: '1 1 160px', padding: '11px 12px', borderRadius: 9, border: 'none',
                        background: '#22c55e', color: '#fff', fontWeight: 800, fontSize: 14,
                        cursor: decidindoAlt === alt.id ? 'default' : 'pointer',
                      }}>
                      {decidindoAlt === alt.id ? 'Aplicando...' : '✓ Dá tempo — aceitar'}
                    </button>
                    <button type="button" disabled={decidindoAlt === alt.id}
                      onClick={() => setRecusandoAlt(alt)}
                      style={{
                        flex: '1 1 160px', padding: '11px 12px', borderRadius: 9, cursor: 'pointer',
                        border: '1.5px solid rgba(239,68,68,.6)', background: 'transparent',
                        color: '#ef4444', fontWeight: 800, fontSize: 14,
                      }}>
                      ✕ Não dá
                    </button>
                  </div>
                </div>
              )
            })}

            {/* Barra de busca de pedido (nº, código iFood, nome ou telefone) */}
            {!semDelivery && (
            <div style={{ position: 'relative', maxWidth: 320, marginBottom: 10 }}>
              <span style={{ position: 'absolute', left: 10, top: '50%', transform: 'translateY(-50%)', pointerEvents: 'none', color: 'var(--text-muted, #9aa0b5)' }} aria-hidden="true">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
              </span>
              <input
                type="search"
                value={buscaPedido}
                onChange={e => setBuscaPedido(e.target.value)}
                placeholder="Buscar pedido (nº, iFood, cliente...)"
                style={{
                  width: '100%', padding: '9px 12px 9px 34px', borderRadius: 20, fontSize: 15,
                  border: '1.5px solid var(--border, #2a2a3a)', background: 'var(--surface, #16161f)',
                  color: 'var(--text)', outline: 'none',
                }}
              />
            </div>
            )}

            {/* Filtro de colunas — some quando está buscando */}
            {!buscaQ && !semDelivery && (
            <div className="pp-chips" style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 12 }}>
              {[
                { id: null,         label: 'Todos',     cor: '#7c3aed', count: pedidosView.length + agendadosView.length + concluidosHojeView.length + mesasFechadasHojeView.length + canceladosHojeView.length },
                // "Agendados" só existe quando há pedido marcado pra depois.
                ...(agendadosView.length > 0
                  ? [{ id: 'agendados', label: 'Agendados', cor: '#0284c7', count: agendadosView.length }]
                  : []),
                // "Mesas" só aparece quando há mesa aberta (autoatendimento por QR)
                ...(comandasView.length > 0
                  ? [{ id: 'mesas', label: 'Mesas', cor: '#db2777', count: comandasView.length }]
                  : []),
                // "A aceitar" só aparece quando há pedido aguardando (esconde quando vazia)
                ...(pedidosView.some(p => p.status === 'aguardando')
                  ? [{ id: 'aceitar', label: 'A aceitar', cor: '#ca8a04', count: pedidosView.filter(p => p.status === 'aguardando').length }]
                  : []),
                { id: 'cozinha',    label: 'Na cozinha', cor: '#1d4ed8', count: pedidosView.filter(p => p.tipo_entrega !== 'retirada' && ['confirmado', 'em_preparo', 'pronto'].includes(p.status)).length },
                { id: 'entrega',    label: 'Em rota', cor: '#7c3aed', count: pedidosView.filter(p => p.tipo_entrega !== 'retirada' && p.status === 'saiu_entrega').length },
                { id: 'retirada',   label: 'Retirada',  cor: '#0891b2', count: pedidosView.filter(p => p.tipo_entrega === 'retirada' && ['confirmado', 'em_preparo', 'pronto', 'saiu_entrega'].includes(p.status)).length },
                { id: 'concluidos', label: 'Concluídos', cor: '#16a34a', count: concluidosHojeView.length + mesasFechadasHojeView.length },
                { id: 'cancelados', label: 'Cancelados', cor: '#dc2626', count: canceladosHojeView.length },
              ].map(f => {
                const ativo = filtroColuna === f.id
                return (
                  <button key={f.label} type="button" onClick={() => setFiltroColuna(f.id)}
                    style={{
                      display: 'inline-flex', alignItems: 'center', gap: 6, padding: '6px 12px',
                      borderRadius: 20, cursor: 'pointer', fontSize: 14, fontWeight: 700,
                      border: `1.5px solid ${ativo ? f.cor : 'var(--border, #2a2a3a)'}`,
                      background: ativo ? f.cor : 'transparent',
                      color: ativo ? '#fff' : 'var(--text-muted, #9aa0b5)',
                    }}>
                    {f.label}
                    <span style={{
                      minWidth: 20, height: 20, borderRadius: 10, padding: '0 6px',
                      display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                      fontSize: 12.5, fontWeight: 800,
                      background: ativo ? 'rgba(255,255,255,.25)' : 'var(--border, #2a2a3a)',
                      color: ativo ? '#fff' : 'var(--text-muted, #9aa0b5)',
                    }}>{f.count}</span>
                  </button>
                )
              })}
            </div>
            )}

            {/* Filtro por origem — só aparece quando há mais de uma origem hoje */}
            {!buscaQ && !semDelivery && (
            <div className="pp-chips" style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 12 }}>
              {[
                { id: null, label: 'Todas origens', cor: '#7c3aed', count: pedidos.length + concluidosHoje.length + canceladosHoje.length },
                // "Mesa (comandas)" saiu daqui — mesas ficam só na seção Mesas.
                { id: 'whatsapp', label: 'WhatsApp', cor: ORIGEM_CONFIG.whatsapp.bg, count: contaOrigem('whatsapp') },
                { id: 'ifood', label: 'iFood', cor: ORIGEM_CONFIG.ifood.bg, count: contaOrigem('ifood') },
                { id: 'balcao', label: 'Balcão', cor: ORIGEM_CONFIG.balcao.bg, count: contaOrigem('balcao') },
                { id: 'cardapio', label: 'Cardápio (loja online)', cor: ORIGEM_CONFIG.cardapio.bg, count: contaOrigem('cardapio') },
                { id: 'app', label: 'App', cor: ORIGEM_CONFIG.app.bg, count: contaOrigem('app') },
              ].map(f => {
                const ativo = filtroOrigem === f.id
                return (
                  <button key={f.label} type="button" onClick={() => setFiltroOrigem(f.id)}
                    style={{
                      display: 'inline-flex', alignItems: 'center', gap: 6, padding: '6px 12px',
                      borderRadius: 20, cursor: 'pointer', fontSize: 14, fontWeight: 700,
                      border: `1.5px solid ${ativo ? f.cor : 'var(--border, #2a2a3a)'}`,
                      background: ativo ? f.cor : 'transparent',
                      color: ativo ? '#fff' : 'var(--text-muted, #9aa0b5)',
                    }}>
                    {f.label}
                    <span style={{
                      minWidth: 20, height: 20, borderRadius: 10, padding: '0 6px',
                      display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                      fontSize: 12.5, fontWeight: 800,
                      background: ativo ? 'rgba(255,255,255,.25)' : 'var(--border, #2a2a3a)',
                      color: ativo ? '#fff' : 'var(--text-muted, #9aa0b5)',
                    }}>{f.count}</span>
                  </button>
                )
              })}
            </div>
            )}

            {/* Resultados da busca (substitui as colunas enquanto tem texto) */}
            {buscaQ && (
              <div className="pp-board" style={{ gridTemplateColumns: 'minmax(0, 460px)' }}>
                <Coluna titulo={`Busca: "${buscaPedido.trim()}"`} cor="#7c3aed" count={resultadosBusca.length} vazio="Nenhum pedido encontrado com esse termo">
                  {resultadosBusca.map(p => (
                    <CardMini key={p.id} pedido={p} entregadores={entregadores} onAvancar={handleAvancar} onVoltar={handleVoltar} onAtribuir={handleAtribuirEntregador} onClick={() => setPedidoDetalhe(p)} />
                  ))}
                </Coluna>
              </div>
            )}

            {!buscaQ && (
            <div className="pp-board" style={filtroColuna ? { gridTemplateColumns: 'minmax(0, 460px)' } : undefined}>
              {(!filtroColuna || filtroColuna === 'mesas') && comandasView.length > 0 && (
                <Coluna titulo="Mesas" cor="#db2777" count={comandasView.length} vazio="Nenhuma mesa aberta">
                  {comandasView.map(c => (
                    <CardMesa key={c.id} comanda={c} taxaPct={Number(empresa?.taxa_servico_pct ?? 0)} onPronto={handleMesaPronto} onItemPronto={handleMesaItemPronto} onFecharConta={setComandaFechando} onConfirmarLiberar={handleConfirmarLiberarMesa} onImprimir={handleImprimirMesa} onImprimirConta={handleImprimirContaMesa} onEditarPreco={handleEditarPrecoMesaItem} podeEditarPreco={podeFinanceiro} onAjustarTaxa={podeFinanceiro ? handleAjustarTaxaMesa : null} />
                  ))}
                </Coluna>
              )}

              {/* Agendados: o que o cliente marcou pra mais tarde. Fica aqui,
                  quieto, até faltar pouco pra hora — só então entra na fila. */}
              {(!filtroColuna || filtroColuna === 'agendados') && agendadosView.length > 0 && (
                <Coluna titulo="Agendados" cor="#0284c7"
                  count={agendadosView.length}
                  vazio="Nada agendado">
                  {agendadosView.map(p => (
                    <CardMini key={p.id} pedido={p} entregadores={entregadores} onClick={() => setPedidoDetalhe(p)} />
                  ))}
                </Coluna>
              )}

              {(!filtroColuna || filtroColuna === 'aceitar') && pedidosView.some(p => p.status === 'aguardando') && (
                <Coluna titulo="A aceitar" cor="#ca8a04"
                  count={pedidosView.filter(p => p.status === 'aguardando').length}
                  vazio="Nenhum pedido novo">
                  {/* Card completo já aqui — o lojista vê tudo e aceita/recusa sem abrir */}
                  {pedidosView.filter(p => p.status === 'aguardando').map(p => (
                    <CardPedido
                      key={p.id}
                      pedido={p}
                      entregadores={entregadores}
                      onConfirmar={(id) => { const ped = pedidos.find(x => x.id === id) || p; handleConfirmar(id, tempoPrevistoMin(ped, empresa)) }}
                      onRecusar={(ped) => setPedidoRecusando(ped)}
                      onExpirado={handleExpirado}
                      onAvancar={handleAvancar}
                      onAtribuir={handleAtribuirEntregador}
                      onEnviarMensagem={(ped) => setPedidoMensagem(ped)}
                      onImprimir={handleImprimir} onImprimirCelular={handleImprimirCelular}
                      nfceHabilitada={nfceHabilitada}
                      onTrocarPagamento={setTrocaPag}
                      onDesconto={setDescontoPed}
                      onEmitirNfce={handleEmitirNfce}
                      nfceEmitindo={nfceEmitindo}
                    />
                  ))}
                </Coluna>
              )}

              {/* Na cozinha: pedidos de ENTREGA em preparo OU prontos aguardando despacho (ficam aqui até despachar) */}
              {((!filtroColuna && pedidosView.some(p => p.tipo_entrega !== 'retirada' && ['confirmado', 'em_preparo', 'pronto'].includes(p.status))) || filtroColuna === 'cozinha') && (
                <Coluna titulo="Na cozinha" cor="#1d4ed8"
                  count={pedidosView.filter(p => p.tipo_entrega !== 'retirada' && ['confirmado', 'em_preparo', 'pronto'].includes(p.status)).length}
                  vazio="Nada em preparo">
                  {pedidosView.filter(p => p.tipo_entrega !== 'retirada' && ['confirmado', 'em_preparo', 'pronto'].includes(p.status)).map(p => (
                    <CardMini key={p.id} pedido={p} entregadores={entregadores} onAvancar={handleAvancar} onVoltar={handleVoltar} onAtribuir={handleAtribuirEntregador} onClick={() => setPedidoDetalhe(p)} />
                  ))}
                </Coluna>
              )}

              {/* Em rota: pedidos de ENTREGA já despachados (só o código do cliente conclui) */}
              {((!filtroColuna && pedidosView.some(p => p.tipo_entrega !== 'retirada' && p.status === 'saiu_entrega')) || filtroColuna === 'entrega') && (
                <Coluna titulo="Em rota" cor="#7c3aed"
                  count={pedidosView.filter(p => p.tipo_entrega !== 'retirada' && p.status === 'saiu_entrega').length}
                  vazio="Ninguém na rua">
                  {pedidosView.filter(p => p.tipo_entrega !== 'retirada' && p.status === 'saiu_entrega').map(p => (
                    <CardMini key={p.id} pedido={p} entregadores={entregadores} onAvancar={handleAvancar} onVoltar={handleVoltar} onAtribuir={handleAtribuirEntregador} onClick={() => setPedidoDetalhe(p)} />
                  ))}
                </Coluna>
              )}

              {/* Retirada: lista separada (não sai pra entrega) — confirma no próprio gestor */}
              {((!filtroColuna && pedidosView.some(p => p.tipo_entrega === 'retirada' && ['confirmado', 'em_preparo', 'pronto', 'saiu_entrega'].includes(p.status))) || filtroColuna === 'retirada') && (
                <Coluna titulo="Retirada" cor="#0891b2"
                  count={pedidosView.filter(p => p.tipo_entrega === 'retirada' && ['confirmado', 'em_preparo', 'pronto', 'saiu_entrega'].includes(p.status)).length}
                  vazio="Nenhuma retirada">
                  {pedidosView.filter(p => p.tipo_entrega === 'retirada' && ['confirmado', 'em_preparo', 'pronto', 'saiu_entrega'].includes(p.status)).map(p => (
                    <CardMini key={p.id} pedido={p} onAvancar={handleAvancar} onVoltar={handleVoltar} onClick={() => setPedidoDetalhe(p)} />
                  ))}
                </Coluna>
              )}

              {((!filtroColuna && (concluidosHojeView.length > 0 || mesasFechadasHojeView.length > 0)) || filtroColuna === 'concluidos') && (
                <Coluna titulo="Concluídos hoje" cor="#16a34a"
                  count={concluidosHojeView.length + mesasFechadasHojeView.length}
                  vazio="Nenhum concluído hoje">
                  {mesasFechadasHojeView.map(m => (
                    <div key={m.id} className="pp-mini" style={{ borderLeft: '3px solid #db2777', cursor: 'default' }}>
                      <div className="pp-mini-top">
                        <span className="pp-mini-num">🍽️ {rotuloComanda(m)} · {fmt(m.total)}</span>
                      </div>
                      <div className="pp-mini-sub">
                        {m.fechada_at ? new Date(m.fechada_at).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' }) : ''} · conta fechada
                      </div>
                      <div className="pp-mini-tags">
                        <span className="pp-mini-badge" style={{ background: '#dcfce7', color: '#166534' }}>Mesa paga</span>
                        {m.forma_pagamento && <span className="pp-mini-itens">{m.forma_pagamento}</span>}
                      </div>
                    </div>
                  ))}
                  {concluidosHojeView.map(p => (
                    <CardMini key={p.id} pedido={p} entregadores={entregadores} onClick={() => setPedidoDetalhe(p)} />
                  ))}
                </Coluna>
              )}

              {((!filtroColuna && canceladosHojeView.length > 0) || filtroColuna === 'cancelados') && (
                <Coluna titulo="Cancelados hoje" cor="#dc2626"
                  count={canceladosHojeView.length}
                  vazio="Nenhum cancelado hoje">
                  {canceladosHojeView.map(p => (
                    <CardMini key={p.id} pedido={p} entregadores={entregadores} onClick={() => setPedidoDetalhe(p)}
                      pediuDeNovo={ehPixNaoPago(p) && jaPediuDeNovo(p, [...pedidos, ...concluidosHoje])} />
                  ))}
                </Coluna>
              )}
            </div>
            )}
          </>
        )}
      </main>

      {/* Modal de recusa */}
      {pedidoRecusando && (
        <ModalRecusa
          pedido={pedidoRecusando}
          onConfirmar={handleConfirmarRecusa}
          onFechar={() => setPedidoRecusando(null)}
        />
      )}

      {/* Modal de aceite — tempo de preparo */}
      {pedidoAceitando && (
        <ModalAceitar
          pedido={pedidoAceitando}
          onConfirmar={(id, minutos) => { handleConfirmar(id, minutos); setPedidoAceitando(null) }}
          onFechar={() => setPedidoAceitando(null)}
        />
      )}

      {/* Modal de mensagem WhatsApp */}
      {pedidoMensagem && (
        <ModalMensagem
          pedido={pedidoMensagem}
          onEnviar={handleEnviarMensagem}
          onFechar={() => setPedidoMensagem(null)}
        />
      )}

      {/* Onde o motoboy está agora (mig 0245) */}
      {mapaEntregador && (
        <ModalMapaEntregador
          entregador={mapaEntregador.entregador}
          pos={mapaEntregador.pos}
          paradas={mapaEntregador.paradas}
          empresa={empresa}
          agora={posAgora}
          onFechar={() => setMapaEntregador(null)}
        />
      )}

      {/* Por que não deu. O cliente está com a tela aberta esperando — um
          "recusado" seco é o que faz ele ligar reclamando.

          Motivos prontos porque na correria ninguém digita: sem os botões,
          o campo volta vazio e o cliente fica sem explicação do mesmo jeito. */}
      {recusandoAlt && (
        <div className="pp-modal-overlay" onClick={() => setRecusandoAlt(null)} style={{ zIndex: 210 }}>
          <div onClick={e => e.stopPropagation()} style={{
            width: 'min(420px, 94vw)', background: 'var(--surface, #16161f)',
            border: '1px solid var(--border, #2a2a3a)', borderRadius: 14, padding: 20,
          }}>
            <h3 style={{ margin: '0 0 4px', fontSize: 16, fontWeight: 800, color: 'var(--text)' }}>
              Por que não dá?
            </h3>
            <p style={{ margin: '0 0 14px', fontSize: 12.5, color: 'var(--text-muted)', lineHeight: 1.5 }}>
              O cliente recebe isso no WhatsApp junto com o aviso.
            </p>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
              {['Já saiu para entrega', 'O pedido já está pronto e embalado', 'Não tenho mais esse item'].map(m => (
                <button key={m} type="button"
                  disabled={decidindoAlt === recusandoAlt.id}
                  onClick={() => decidirAlteracao(recusandoAlt, false, m)}
                  style={{
                    padding: '11px 13px', borderRadius: 9, cursor: 'pointer', textAlign: 'left',
                    border: '1.5px solid var(--border, #2a2a3a)', background: 'transparent',
                    color: 'var(--text)', fontSize: 14, fontWeight: 700,
                  }}>{m}</button>
              ))}
              <button type="button"
                disabled={decidindoAlt === recusandoAlt.id}
                onClick={() => decidirAlteracao(recusandoAlt, false, null)}
                style={{
                  padding: '11px 13px', borderRadius: 9, cursor: 'pointer', textAlign: 'left',
                  border: '1px dashed var(--border, #2a2a3a)', background: 'transparent',
                  color: 'var(--text-muted)', fontSize: 13.5,
                }}>Outro motivo (não avisa qual)</button>
            </div>
            <button type="button" onClick={() => setRecusandoAlt(null)}
              style={{
                width: '100%', marginTop: 12, padding: '9px', borderRadius: 9, cursor: 'pointer',
                border: 'none', background: 'transparent', color: 'var(--text-muted)', fontSize: 13,
              }}>Voltar</button>
          </div>
        </div>
      )}

      {/* Complementos do item montado na conversa (mesma tela do balcão).
          No PC ele vai DENTRO da coluna da sacola (ver o aside lá embaixo),
          pra conversa continuar à vista: coberta, quem atende escolhia o sabor
          de cabeça, sem poder reler o que o cliente pediu. Aqui fica só o
          caminho do celular, onde não existe coluna e a tela é uma só. */}
      {produtoCompChat && !seletorNaColuna && (
        <ModalComplementos
          produto={produtoCompChat}
          iniciais={produtoCompChat.iniciais ?? []}
          onFechar={fecharSeletorDoChat}
          onConfirmar={adicionarComComplementosNoChat}
          onEnviarLista={enviarListaDeSabores}
          enviandoLista={enviandoLista}
        />
      )}

      {/* Modal de venda no balcão (PDV).
          `key` fixa: sem ela, o React casava este modal por POSIÇÃO no meio de
          dezenas de irmãos condicionais. Bastava um irmão acima aparecer ou
          sumir pra ele jogar a tela fora e montar outra — e quem estava
          digitando o endereço perdia o foco a cada letra (25/10/2026). */}
      {vendaAberta && (
        <ModalVenda
          key="venda-balcao"
          empresa={empresa}
          onFechar={() => setVendaAberta(false)}
          onCriado={carregarPedidos}
        />
      )}

      {/* Edição de um pedido de balcão */}
      {vendaEditando && (
        <ModalVenda
          key={`venda-edit-${vendaEditando.id}`}
          empresa={empresa}
          pedidoEdicao={vendaEditando}
          onFechar={() => setVendaEditando(null)}
          onCriado={carregarPedidos}
        />
      )}

      {comandaFechando && (
        <ModalFecharConta
          comanda={comandaFechando}
          taxaPct={Number(empresa?.taxa_servico_pct ?? 0)}
          onFechar={() => setComandaFechando(null)}
          onConfirmar={handleFecharConta}
        />
      )}

      {/* Detalhe do pedido — card completo ao clicar num card compacto */}
      {pedidoDetalhe && (
        <div className="pp-modal-overlay" onClick={() => setPedidoDetalhe(null)} style={{ zIndex: 120 }}>
          <div onClick={e => e.stopPropagation()} style={{ width: 'min(440px, 94vw)', maxHeight: '92vh', overflowY: 'auto' }}>
            <CardPedido
              pedido={pedidos.find(p => p.id === pedidoDetalhe.id) || concluidosHoje.find(p => p.id === pedidoDetalhe.id) || canceladosHoje.find(p => p.id === pedidoDetalhe.id) || pedidoDetalhe}
              onConfirmar={(id) => {
                const p = pedidos.find(x => x.id === id) || pedidoDetalhe
                setPedidoDetalhe(null)
                handleConfirmar(id, tempoPrevistoMin(p, empresa))
              }}
              onRecusar={(p) => { setPedidoRecusando(p); setPedidoDetalhe(null) }}
              onExpirado={(id) => { handleExpirado(id); setPedidoDetalhe(null) }}
              onAvancar={(id, st) => { handleAvancar(id, st); setPedidoDetalhe(null) }}
              onAtribuir={handleAtribuirEntregador}
              onEditar={(p) => { setVendaEditando(p); setPedidoDetalhe(null) }}
              onEnviarMensagem={(p) => { setPedidoMensagem(p); setPedidoDetalhe(null) }}
              onImprimir={handleImprimir} onImprimirCelular={handleImprimirCelular}
              entregadores={entregadores}
              nfceHabilitada={nfceHabilitada}
              onTrocarPagamento={setTrocaPag}
                      onDesconto={setDescontoPed}
              onEmitirNfce={handleEmitirNfce}
              nfceEmitindo={nfceEmitindo}
            />
            {(() => {
              const p = canceladosHoje.find(x => x.id === pedidoDetalhe.id)
              if (!p || !ehPixNaoPago(p)) return null
              return (
                <div style={{ background: `var(--surface, #1c1c28)`, border: `2px solid #d97706`, borderRadius: 12, padding: 12, marginTop: 8 }}>
                  <div style={{ fontWeight: 800, color: `var(--text)`, fontSize: 14 }}>O cliente não pagou o Pix</div>
                  {jaPediuDeNovo(p, [...pedidos, ...concluidosHoje]) && (
                    <div style={{ color: `#d97706`, fontSize: 12, fontWeight: 700, marginTop: 4 }}>
                      Atenção: este cliente já fez outro pedido depois deste.
                    </div>
                  )}
                  <div style={{ color: `var(--text-muted)`, fontSize: 12, margin: `4px 0 8px` }}>
                    Falou com o cliente? Reative e cobre na entrega:
                  </div>
                  <div style={{ display: `grid`, gridTemplateColumns: `1fr 1fr`, gap: 6 }}>
                    {FORMAS_REATIVAR.map(([forma, rotulo]) => (
                      <button key={forma} type="button" disabled={reativando} onClick={() => reativarPedido(p, forma, rotulo)}
                        style={{ padding: `10px 6px`, borderRadius: 8, border: `none`, background: `#16a34a`, color: `#fff`, fontWeight: 700, cursor: `pointer`, opacity: reativando ? 0.6 : 1 }}>
                        {rotulo}
                      </button>
                    ))}
                  </div>
                </div>
              )
            })()}
          </div>
        </div>
      )}

      {taxaEditando && (
        <ModalTaxaMotoboy
          pedido={taxaEditando}
          onFechar={() => setTaxaEditando(null)}
          onSalvo={patch => {
            const id = taxaEditando.id
            setEntregasConcluidas(prev => prev.map(p => (p.id === id ? { ...p, ...patch } : p)))
            setPedidos(prev => prev.map(p => (p.id === id ? { ...p, ...patch } : p)))
          }}
        />
      )}

      {modalCodRetirada && (
        <ModalCodigoRetirada
          pedido={modalCodRetirada}
          onCancelar={() => setModalCodRetirada(null)}
          onOk={() => { const p = modalCodRetirada; setModalCodRetirada(null); handleAvancar(p.id, 'entregue', { __codigoOk: true }) }}
        />
      )}

      {/* ── Gaveta lateral direita ── */}
      {painelDireito && (
        <aside className="pp-drawer" style={{
          // right:56 reserva o menu de ícones; a largura precisa descontar isso
          // (senão no celular 94vw + 56px estoura a tela e corta o lado esquerdo).
          //
          // No PC ela pega METADE da tela: atender pelo gestor é ler conversa e
          // montar sacola ao mesmo tempo, e 480px espremia as duas coisas num
          // monitor que tem espaço sobrando. A outra metade continua mostrando
          // os pedidos, que é o que a loja não pode perder de vista.
          position: 'fixed', top: 60, right: 56, bottom: 0, zIndex: 39,
          // Com a sacola aberta o chat encolhe: quem está montando o pedido
          // precisa de campo pra digitar, e ler a conversa é olhar de relance.
          width: telaGrande
            ? (sacolaLateral && painelDireito === 'chat'
              ? 'min(46vw, calc(100vw - 80px))'
              : 'min(50vw, calc(100vw - 80px))')
            : 'min(480px, calc(100vw - 64px))',
          background: 'var(--surface, #16161f)', borderLeft: '1px solid var(--border, #2a2a3a)',
          boxShadow: '-8px 0 24px rgba(0,0,0,.25)', overflowX: 'hidden',
          // Mensagens: sem folga nas bordas e sem rolagem da gaveta — a lista e a
          // conversa rolam cada uma por dentro, como no WhatsApp.
          ...(painelDireito === 'chat'
            ? { overflowY: 'hidden', padding: 0, display: 'flex', flexDirection: 'column' }
            : { overflowY: 'auto', padding: telaGrande ? 22 : 16 }),
        }}>
          {painelDireito !== 'chat' && (
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 14 }}>
            <h3 style={{ margin: 0, fontSize: 15, fontWeight: 800, color: 'var(--text)' }}>
              {painelDireito === 'impressora' ? 'Impressora'
                : painelDireito === 'pedidos' ? 'Pedidos finalizados'
                : painelDireito === 'chat' ? 'Mensagens'
                : painelDireito === 'entregadores' ? 'Entregadores'
                : 'Catálogo'}
            </h3>
            <button type="button" onClick={() => setPainelDireito(null)} aria-label="Fechar"
              style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-muted)', fontSize: 22, lineHeight: 1 }}>
              ×
            </button>
          </div>
          )}

          {/* Painel: Mensagens (chat App + Loja online) */}
          {painelDireito === 'chat' && chamados.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8, padding: '12px 12px 4px', flexShrink: 0, maxHeight: '40%', overflowY: 'auto' }}>
              {(() => {
                // O sino só grita enquanto tem gente esperando de verdade.
                // Depois que a loja clicou em "Responder aqui" em todos, o
                // título deixa de ser alarme e vira lembrete.
                const esperando = chamados.filter(c => !chamadosSilenciados.has(c.id)).length
                return (
                  <div style={{
                    fontSize: 11, fontWeight: 800, letterSpacing: '.04em',
                    color: esperando ? '#f87171' : '#eab308',
                  }}>
                    {esperando
                      ? '🔔 ESPERANDO ATENDENTE NO WHATSAPP'
                      : '💬 EM ATENDIMENTO — RESPONDA E FECHE O CHAMADO'}
                  </div>
                )
              })()}
              {chamados.map(c => {
                const indoResponder = chamadosSilenciados.has(c.id)
                return (
                <div key={c.id} style={{
                  // Vermelho é "ninguém foi ainda". Depois do clique vira âmbar:
                  // o chamado continua aberto (falta responder e fechar), mas
                  // parou de ser urgente — e parou de tocar.
                  border: `1px solid ${indoResponder ? 'rgba(234,179,8,.55)' : 'rgba(220,38,38,.5)'}`,
                  borderRadius: 10,
                  padding: telaGrande ? '14px 16px' : '10px 12px',
                  background: indoResponder ? 'rgba(234,179,8,.10)' : 'rgba(220,38,38,.10)',
                }}>
                  <div style={{ fontSize: telaGrande ? 17 : 13.5, fontWeight: 700, color: 'var(--text)' }}>
                    {c.nome || foneBonito(c.phone)}
                  </div>
                  {c.nome && (
                    <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{foneBonito(c.phone)}</div>
                  )}
                  {c.motivo && (
                    <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 4 }}>"{c.motivo}"</div>
                  )}
                  <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
                    {/* Responde AQUI, não no app da loja. A resposta digitada
                        aqui fica gravada na conversa — é ela que o robô lê pra
                        continuar de onde a pessoa parou. Respondendo pelo
                        celular, ele volta sem saber o que foi dito. */}
                    <button type="button"
                      onClick={() => { silenciarChamado(c.id); abrirConversaDoChamado(c.phone) }}
                      style={{
                        flex: 1, padding: telaGrande ? '12px 14px' : '8px 10px', borderRadius: 8,
                        cursor: 'pointer', border: 'none',
                        background: indoResponder ? 'rgba(34,197,94,.25)' : '#22c55e',
                        color: indoResponder ? '#4ade80' : '#fff',
                        fontSize: telaGrande ? 15.5 : 12, fontWeight: 800,
                      }}>{indoResponder ? '💬 Respondendo…' : '💬 Responder aqui'}</button>
                  </div>
                  {/* Duas saídas, e a diferença é quem continua falando com o
                      cliente. Devolver é o caso comum: o robô travou numa
                      pergunta, a pessoa respondeu, e o pedido segue sozinho. */}
                  <div style={{ display: 'flex', gap: 8, marginTop: 6 }}>
                    <button type="button" onClick={() => atenderChamado(c.id, { devolverAoRobo: true })}
                      title="O robô volta a responder este cliente e continua de onde parou"
                      style={{
                        flex: 1, padding: '7px 10px', borderRadius: 8, cursor: 'pointer', fontSize: 12, fontWeight: 800,
                        border: '1px solid rgba(124,58,237,.6)', background: 'rgba(124,58,237,.15)', color: '#a78bfa',
                      }}>🤖 Devolver pro robô</button>
                    <button type="button" onClick={() => { atenderChamado(c.id); setBotPausado(true) }}
                      title="Você segue a conversa; o robô fica quieto por 12h neste número. Pra devolver depois, abra a conversa: o botão fica lá dentro"
                      style={{
                        flex: 1, padding: '7px 10px', borderRadius: 8, cursor: 'pointer', fontSize: 12, fontWeight: 800,
                        border: '1px solid var(--border, #2a2a3a)', background: 'transparent', color: 'var(--text-muted)',
                      }}>Assumi a conversa</button>
                  </div>
                </div>
                )
              })}
            </div>
          )}

          {painelDireito === 'chat' && (() => {
            // WHATSAPP WEB / WHATSAPP DO CELULAR (18/11/2026).
            // No computador a lista de conversas fica SEMPRE à vista, numa coluna
            // ao lado da conversa aberta (como o WhatsApp Web; sem conversa aberta,
            // o lado direito mostra um painel vazio). Antes ela sumia ao abrir
            // alguém, e quem atendia tinha que voltar pra saber se outro cliente
            // tinha falado — num horário de pico isso é cliente esperando sem
            // ninguém saber. No celular continua uma tela de cada vez, como o
            // WhatsApp do celular: lá não cabem as duas.
            const lista = (
              <div className={`atw atw-emb atw-emb-lista${telaGrande ? ' col' : ''}`}>
                <div className="atw-head">
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div className="atw-head-titulo">Mensagens</div>
                    <div className="atw-head-sub">
                      {chatThreads.length} conversa{chatThreads.length === 1 ? '' : 's'}
                    </div>
                  </div>
                  <button type="button" className="atw-icone" onClick={() => setPainelDireito(null)} aria-label="Fechar" title="Fechar">
                    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M19 6.41 17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z" /></svg>
                  </button>
                </div>

                {/* Procurar conversa pelo número do cliente. A caixa mostra só
                    o dia de hoje; a busca vai no banco e traz os dias de trás. */}
                <div className="atw-busca-caixa">
                  <input
                    type="search"
                    className="atw-busca"
                    value={buscaChat}
                    onChange={e => setBuscaChat(e.target.value)}
                    placeholder="Buscar por número ou nome"
                  />
                </div>
                {buscaChatT && (
                  <div className="atw-nota">
                    {buscandoChat
                      ? 'Procurando...'
                      : buscaChatT.length < 3
                        ? 'Digite pelo menos 3 números do telefone'
                        : `${chatThreads.length} conversa${chatThreads.length === 1 ? '' : 's'} — inclui dias anteriores`}
                  </div>
                )}

                <div className="atw-rolagem">
                  {chatThreads.length === 0 ? (
                    <div className="atw-vazio">
                      {buscaChatT ? (
                        <>Nenhuma conversa com <b>{buscaChatT}</b>.<br />
                        Tente só os últimos números do telefone.</>
                      ) : (
                        <>Nenhuma conversa ainda.<br />
                        Mensagens do app, da loja online e do WhatsApp aparecem aqui.</>
                      )}
                    </div>
                  ) : chatThreads.map(t => {
                    const ultima = t.msgs[t.msgs.length - 1]
                    const nomeT = t.cliente_nome || telefoneBonito(t.cliente_ref) || 'Cliente'
                    // Conversa de outro dia (só aparece na busca): a hora sozinha
                    // faria "14:20" de três semanas atrás passar por hoje.
                    const deHoje = new Date(ultima.created_at).toDateString() === new Date().toDateString()
                    const hora = deHoje ? horaCurta(ultima.created_at) : horaLista(ultima.created_at)
                    const canalLbl = CANAL_LABEL[t.canal] ?? t.canal
                    const previa = ultima.texto || (ultima.midia_tipo ? '📎 Arquivo' : '')
                    return (
                      <button key={t.key} type="button" onClick={() => abrirThread(t)}
                        className={`atw-item${t.key === chatAberto ? ' ativo' : ''}`}>
                        <span className="atw-av-wrap">
                          <span className="atw-avatar" style={{ background: corAvatar(t.cliente_ref) }}>{inicialDe(nomeT)}</span>
                        </span>
                        <span className="atw-item-corpo">
                          <span className="atw-item-linha">
                            <span className={`atw-item-nome${t.unread ? ' forte' : ''}`}>{nomeT}</span>
                            <span className={`atw-item-hora${t.unread ? ' nova' : ''}`}>{hora}</span>
                          </span>
                          <span className="atw-item-linha">
                            <span className="atw-item-previa">
                              <span className="atw-chip" style={{ background: t.canal === 'app' ? '#f97316' : t.canal === 'whatsapp' ? '#16a34a' : '#3b82f6' }}>{canalLbl}</span>
                              <span>{ultima.remetente === 'loja' ? (ultima.bot ? '🤖 ' : 'Você: ') : ''}{previa}</span>
                            </span>
                            {t.unread > 0 && <span className="atw-badge">{t.unread}</span>}
                          </span>
                        </span>
                      </button>
                    )
                  })}
                </div>
              </div>
            )
            // O <ChatConversa> só pode ser montado com conversa aberta: ele lê
            // thread.canal, e sem thread isso derruba a tela.
            const conversa = threadAberta ? (
              <ChatConversa
                thread={threadAberta}
                texto={chatTexto}
                onTexto={setChatTexto}
                enviando={enviandoChat}
                onEnviar={enviarChat}
                onVoltar={() => { setChatAberto(null); setChatAviso(null) }}
                canalLabel={CANAL_LABEL[threadAberta.canal] ?? threadAberta.canal}
                aviso={chatAviso}
                empresaId={empresa?.id}
                onEscolherProduto={escolherProdutoNoChat}
                botPausado={botPausado}
                onDevolverAoRobo={devolverConversaAoRobo}
                onPausarRobo={pausarConversaRobo}
                sacola={sacolaChat}
                onQtdSacola={mudarQtdSacola}
                onQtdDiretaSacola={definirQtdSacola}
                empresa={empresa}
                onFinalizarPedido={finalizarPedidoDoChat}
                salvandoPedido={salvandoPedidoChat}
                onAvulsoSacola={item => setSacolaChat(prev => [...prev, item])}
                onEditarSacola={editarItemDaSacola}
                onObsSacola={mudarObsSacola}
                onEnviarSacola={enviarSacolaDoChat}
                enviandoSacola={enviandoSacola}
                onAbrirSacola={() => setSacolaLateral(true)}
                onPedirLocalizacao={pedirLocalizacaoNoChat}
                onUsarLocalizacao={usarLocalizacaoNoPedido}
                onUsarEndereco={end => usarEnderecoDaConversa(end)}
                onNomeDoCliente={nomearClienteDaConversa}
                cadastroVersao={cadastroVersao}
                pinChat={pinChat}
                enderecoRobo={enderecoRobo}
                onEnviarCategoria={enviarListaDaCategoria}
                enviandoCategoria={enviandoLista}
                roboLigado={roboLigado}
              />
            ) : null
            if (!telaGrande) return <div className="atw-emb-split">{conversa ?? lista}</div>
            return (
              <div className="atw-emb-split">
                {lista}
                {conversa ?? (
                  <div className="atw atw-emb-vazio">
                    <b>Mensagens da loja</b>
                    <span>Escolha uma conversa ao lado para responder.</span>
                  </div>
                )}
              </div>
            )
          })()}

          {/* Painel: Impressora */}
          {painelDireito === 'impressora' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
              {/* Atualizar o app (pegar versão nova na hora) */}
              <AtualizarAppCard />

              {/* Impressora FWC — configuração ao vivo dentro do gestor. No app do
                  celular não tem PC pra procurar: ficava "Procurando…" pra sempre. */}
              {!ehAppNativo() && <ImpressoraFWCPanel empresaId={empresa?.id} />}

              {/* Impressora do celular (Bluetooth) — caminho separado, sem PC */}
              <ImpressoraCelularPanel empresa={empresa} />

              <div>
                <div style={{ fontSize: 12, fontWeight: 700, color: 'var(--text-muted)', marginBottom: 6 }}>Largura do cupom</div>
                <div style={{ display: 'flex', gap: 8 }}>
                  {['80mm', '58mm'].map(w => (
                    <button key={w} type="button" onClick={() => escolherLargura(w)} style={{
                      flex: 1, padding: '8px 0', borderRadius: 8, cursor: 'pointer', fontWeight: 700, fontSize: 13,
                      border: `1.5px solid ${larguraCupom === w ? 'var(--primary, #7c3aed)' : 'var(--border, #2a2a3a)'}`,
                      background: larguraCupom === w ? 'rgba(124,58,237,.15)' : 'transparent',
                      color: larguraCupom === w ? 'var(--primary, #a78bfa)' : 'var(--text)',
                    }}>{w}</button>
                  ))}
                </div>
              </div>

              {/* Cupom — o que aparece */}
              <div style={{ border: '1px solid var(--border, #2a2a3a)', borderRadius: 10, padding: 12, display: 'flex', flexDirection: 'column', gap: 12 }}>
                <span style={{ fontSize: 12, fontWeight: 700, color: 'var(--text-muted)' }}>Cupom — o que aparece</span>

                <div>
                  <div style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 6 }}>Tamanho da fonte</div>
                  <div style={{ display: 'flex', gap: 8 }}>
                    {[['normal', 'Normal'], ['grande', 'Grande']].map(([v, lbl]) => {
                      const ativo = (cupomCfg.fonte === 'grande' ? 'grande' : 'normal') === v
                      return (
                        <button key={v} type="button" onClick={() => setCupom({ fonte: v })} style={{
                          flex: 1, padding: '8px 0', borderRadius: 8, cursor: 'pointer', fontWeight: 700, fontSize: 13,
                          border: `1.5px solid ${ativo ? 'var(--primary, #7c3aed)' : 'var(--border, #2a2a3a)'}`,
                          background: ativo ? 'rgba(124,58,237,.15)' : 'transparent',
                          color: ativo ? 'var(--primary, #a78bfa)' : 'var(--text)',
                        }}>{lbl}</button>
                      )
                    })}
                  </div>
                </div>

                <p style={{ fontSize: 11, color: 'var(--text-muted)', margin: 0, lineHeight: 1.4 }}>
                  Todas as informações do pedido (telefone, endereço, taxa, observações, código e itens) saem sempre no cupom.
                </p>
              </div>

              {/* O que ESTE computador imprime — por origem (controla o app FWC deste PC) */}
              {fwcAppImprime && fwcVersao >= 11 ? (
                <div style={{ border: '1px solid var(--border, #2a2a3a)', borderRadius: 10, padding: 12, display: 'flex', flexDirection: 'column', gap: 6 }}>
                  <span style={{ fontSize: 12, fontWeight: 700, color: 'var(--text-muted)' }}>O que ESTE computador imprime</span>
                  <p style={{ fontSize: 11, color: 'var(--text-muted)', margin: '0 0 4px', lineHeight: 1.4 }}>
                    Ligue só o que deve sair NESTA impressora. Ex.: PC da cozinha = só <b>Mesa</b>; PC do delivery = tudo <b>menos Mesa</b>.
                  </p>
                  {FWC_ORIGENS.map(({ k, lbl }) => (
                    <ToggleRow key={k} label={lbl} ativo={fwcFiltros?.[k] !== false} onToggle={() => toggleFwcFiltro(k)} />
                  ))}
                </div>
              ) : fwcAppImprime ? (
                <p style={{ fontSize: 11, color: '#a16207', lineHeight: 1.4, margin: 0, background: 'rgba(161,98,7,.08)', border: '1px solid #a16207', borderRadius: 8, padding: '8px 10px' }}>
                  ⚠️ Clique em <b>"Atualizar agora"</b> aqui em cima pra atualizar o app e liberar a escolha do que cada computador imprime.
                </p>
              ) : null}

              {fwcAppImprime && (
                <div style={{ fontSize: 12, color: '#16a34a', fontWeight: 700, background: 'rgba(34,197,94,.08)', border: '1px solid #16a34a', borderRadius: 8, padding: '8px 10px' }}>
                  ✓ Pedidos de delivery/balcão imprimem sozinhos pelo <b>app FWC</b>. O toggle abaixo vale só pra impressão pelo <b>navegador</b> (ex.: mesa/comanda).
                </div>
              )}
              <ToggleRow label={fwcAppImprime ? 'Auto-imprimir pelo navegador (mesa)' : 'Imprimir automático'} ativo={autoImprimir} onToggle={toggleAutoImprimir} />
              <ToggleRow label="Aceitar pedido automático" ativo={aceitarAuto} onToggle={toggleAceitarAuto} />
              {aceitarAuto && (
                <p style={{ fontSize: 11, color: '#a16207', lineHeight: 1.4, margin: '-4px 0 0' }}>
                  ⚠️ Todo pedido novo é aceito sozinho, sem revisar. Bom pra quem confia no fluxo (ex.: iFood/app).
                </p>
              )}
              <ToggleRow label="Som (pedidos e WhatsApp)" ativo={somAtivo} onToggle={toggleSom} />

              <button type="button" onClick={imprimirTeste} style={{
                padding: '10px 0', borderRadius: 8, border: 'none', cursor: 'pointer',
                background: 'var(--primary, #7c3aed)', color: '#fff', fontWeight: 700, fontSize: 14,
              }}>
                Imprimir cupom de teste
              </button>
            </div>
          )}

          {/* Painel: Pedidos finalizados (histórico + reimpressão) */}
          {painelDireito === 'pedidos' && (
            loadingHist ? (
              <div style={{ textAlign: 'center', color: 'var(--text-muted)', padding: 20, fontSize: 13 }}>Carregando...</div>
            ) : historico.length === 0 ? (
              <div style={{ textAlign: 'center', color: 'var(--text-muted)', padding: 20, fontSize: 13 }}>Nenhum pedido finalizado ainda.</div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {historico.map(p => {
                  const st = BADGE_STATUS_COR[p.status] ?? BADGE_STATUS_COR.entregue
                  return (
                    <div key={p.id} style={{
                      border: '1px solid var(--border, #2a2a3a)', borderRadius: 10, padding: '10px 12px',
                      display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8,
                    }}>
                      <div style={{ minWidth: 0 }}>
                        <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--text)' }}>
                          #{p.numero_pedido ?? p.id.slice(-4).toUpperCase()} · {fmt(p.total)}
                        </div>
                        <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                          {new Date(p.created_at).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })} · {p.cliente_nome || '—'}
                        </div>
                        <span style={{ fontSize: 10, fontWeight: 700, padding: '1px 7px', borderRadius: 20, background: st.bg, color: st.color }}>
                          {LABEL_STATUS[p.status] ?? p.status}
                        </span>
                        {p.status === 'cancelado' && chegouAPagar(p) && (
                          <span style={{ fontSize: 10, fontWeight: 700, marginLeft: 6, color: '#16a34a' }}>cliente tinha pago</span>
                        )}
                        {ehPixNaoPago(p) && (
                          <span style={{ fontSize: 10, fontWeight: 700, marginLeft: 6, color: '#d97706' }}>não pagou o Pix</span>
                        )}
                      </div>
                      <button type="button" onClick={() => reimprimirPedido(p)} title="Reimprimir cupom"
                        style={{ background: 'none', border: '1px solid var(--border, #2a2a3a)', borderRadius: 8, cursor: 'pointer', padding: 6, color: 'var(--text-muted)', flexShrink: 0 }}>
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <polyline points="6 9 6 2 18 2 18 9"/>
                          <path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/>
                          <rect x="6" y="14" width="12" height="8"/>
                        </svg>
                      </button>
                    </div>
                  )
                })}
              </div>
            )
          )}

          {/* Painel: Catálogo (pausar/ativar itens da loja online) */}
          {painelDireito === 'catalogo' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <p style={{ fontSize: 11, color: 'var(--text-muted)', lineHeight: 1.5, margin: 0 }}>
                Pause um item quando ele acabar — ele <strong>some da loja online na hora</strong>. Reative quando voltar ao estoque. A <strong>⭐</strong> põe o item nos destaques do topo da loja online. Em quem controla estoque, <strong>＋ Estoque</strong> lança o que chegou (só soma).
              </p>
              <input
                type="search"
                value={buscaCatalogo}
                onChange={e => setBuscaCatalogo(e.target.value)}
                placeholder="Buscar produto..."
                style={{
                  width: '100%', padding: '8px 10px', borderRadius: 8,
                  border: '1px solid var(--border, #2a2a3a)', background: 'var(--bg, #0f0f1a)',
                  color: 'var(--text)', fontSize: 13,
                }}
              />
              {loadingCatalogo ? (
                <div style={{ textAlign: 'center', color: 'var(--text-muted)', padding: 20, fontSize: 13 }}>Carregando...</div>
              ) : catalogoFiltrado.length === 0 ? (
                <div style={{ textAlign: 'center', color: 'var(--text-muted)', padding: 20, fontSize: 13 }}>
                  {buscaCatalogo ? 'Nada encontrado.' : 'Nenhum item cadastrado.'}
                </div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                  {catalogoPorCategoria(catalogoFiltrado).map(({ categoria, itens }) => (
                  <div key={categoria} style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    {/* Cabeçalho da categoria: gruda no topo enquanto rola, senão
                        numa lista longa some e o lojista perde onde está.
                        Clicar abre/fecha — durante uma busca fica tudo aberto,
                        senão o resultado ficaria escondido atrás da categoria. */}
                    <button
                      type="button"
                      onClick={() => toggleCategoriaCat(categoria)}
                      aria-expanded={!!buscaCat || catCatsAbertas.has(categoria)}
                      style={{
                        position: 'sticky', top: 0, zIndex: 2,
                        background: 'var(--surface, #16161f)',
                        border: 'none', width: '100%', textAlign: 'left', cursor: 'pointer',
                        padding: '8px 2px', margin: '0 -2px',
                        display: 'flex', alignItems: 'center', gap: 8,
                        fontSize: 11.5, fontWeight: 800, letterSpacing: '.04em',
                        textTransform: 'uppercase', color: 'var(--primary, #7c3aed)',
                      }}
                    >
                      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"
                        style={{ flexShrink: 0, transform: (!!buscaCat || catCatsAbertas.has(categoria)) ? 'rotate(90deg)' : 'none', transition: 'transform .15s' }} aria-hidden="true">
                        <polyline points="9 18 15 12 9 6" />
                      </svg>
                      {categoria}
                      <span style={{ color: 'var(--text-muted)', fontWeight: 700, letterSpacing: 0, textTransform: 'none' }}>
                        {itens.length}
                      </span>
                      <span style={{ flex: 1, height: 1, background: 'var(--border, #2a2a3a)' }} />
                    </button>
                  {(!!buscaCat || catCatsAbertas.has(categoria)) && itens.map(prod => {
                    const pausado = prod.disponivel_delivery === false
                    const prodBate = bateProduto(prod)
                    const grupos = gruposDaBusca(prod.id, prodBate)
                    const temComp = grupos.length > 0
                    // Quando o produto entrou na lista por causa de um complemento,
                    // já abre o accordion — senão o lojista busca e não vê o que achou.
                    const achouNoComp = !!buscaCat && !prodBate && temComp
                    const aberto = catExpandido.has(prod.id) || achouNoComp
                    return (
                      <div key={prod.id} style={{ border: '1px solid var(--border, #2a2a3a)', borderRadius: 10, overflow: 'hidden' }}>
                        {/* Linha do produto.
                            `flexWrap` + a base de 200px no nome: no PC cabe tudo
                            numa fileira so, e no CELULAR os botoes descem pra
                            linha de baixo em vez de espremer o nome ate sumir.
                            Eram ate CINCO botoes (Complementos, estrela,
                            + Estoque, Baixa, Pausar) num grupo que nao encolhia
                            (`flexShrink: 0`) - por isso a tela so servia no PC
                            (relato do usuario, 16/10/2026). */}
                        <div style={{
                          padding: '10px 12px', display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                          gap: 8, flexWrap: 'wrap',
                          opacity: pausado ? 0.6 : 1,
                        }}>
                          <div style={{ minWidth: 0, flex: '1 1 200px' }}>
                            <div style={{ fontSize: 14, fontWeight: 700, color: 'var(--text)', lineHeight: 1.25 }}>
                              {prod.nome}
                            </div>
                            <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                              <PrecoEditavel
                                id={prod.id}
                                valor={prod.preco_venda}
                                podeEditar={podeFinanceiro}
                                onSalvo={(novo) => setCatalogo(prev =>
                                  prev.map(x => x.id === prod.id ? { ...x, preco_venda: novo } : x))}
                              />
                              {prod.categoria ? ` · ${prod.categoria}` : ''}
                              {pausado && <span style={{ color: '#dc2626', fontWeight: 700 }}> · Pausado</span>}
                            </div>
                          </div>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', marginLeft: 'auto' }}>
                            {temComp && (
                              <button
                                type="button"
                                onClick={() => toggleExpandirCat(prod.id)}
                                style={{
                                  display: 'flex', alignItems: 'center', gap: 5, padding: '6px 10px', borderRadius: 8, cursor: 'pointer',
                                  fontWeight: 700, fontSize: 12, border: '1.5px solid',
                                  borderColor: aberto ? '#2563eb' : 'var(--border, #2a2a3a)',
                                  background: aberto ? 'rgba(37,99,235,.12)' : 'transparent',
                                  color: aberto ? '#2563eb' : 'var(--text-muted)',
                                }}
                                title="Ver e pausar os complementos"
                              >
                                Complementos
                                <span style={{ fontSize: 10, fontWeight: 800, background: 'rgba(148,163,184,.25)', borderRadius: 20, padding: '0 6px' }}>{grupos.length}</span>
                                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"
                                  style={{ transform: aberto ? 'rotate(180deg)' : 'none', transition: 'transform .15s' }} aria-hidden="true">
                                  <polyline points="6 9 12 15 18 9" />
                                </svg>
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => toggleDestaqueProduto(prod)}
                              aria-pressed={!!prod.destaque}
                              title={prod.destaque ? 'Tirar dos destaques da loja online' : 'Pôr nos destaques da loja online'}
                              style={{
                                padding: '6px 9px', borderRadius: 8, cursor: 'pointer', fontSize: 14, lineHeight: 1, border: '1.5px solid',
                                borderColor: prod.destaque ? '#f59e0b' : 'var(--border, #2a2a3a)',
                                background: prod.destaque ? 'rgba(245,158,11,.15)' : 'transparent',
                                filter: prod.destaque ? 'none' : 'grayscale(1)', opacity: prod.destaque ? 1 : 0.55,
                              }}
                            >⭐</button>
                            {/* Entrada de estoque: só em produto que controla estoque.
                                Nos outros o saldo não quer dizer nada. */}
                            {prod.controla_estoque !== false && (
                              <button
                                type="button"
                                onClick={() => {
                                  setErroEntrada(null)
                                  setEntradaQtd('')
                                  setEntradaAberta(entradaAberta === prod.id ? null : prod.id)
                                }}
                                title="Lançar entrada de estoque (só soma)"
                                style={{
                                  display: 'flex', alignItems: 'center', gap: 5, padding: '6px 10px', borderRadius: 8, cursor: 'pointer',
                                  fontWeight: 700, fontSize: 12, border: '1.5px solid',
                                  borderColor: entradaAberta === prod.id ? '#16a34a' : 'var(--border, #2a2a3a)',
                                  background: entradaAberta === prod.id ? 'rgba(34,197,94,.12)' : 'transparent',
                                  color: entradaAberta === prod.id ? '#16a34a' : 'var(--text-muted)',
                                }}
                              >
                                ＋ Estoque
                                <span style={{ fontSize: 10, fontWeight: 800, background: 'rgba(148,163,184,.25)', borderRadius: 20, padding: '0 6px' }}>
                                  {Number(saldoEstoque[prod.id]) || 0}
                                </span>
                              </button>
                            )}
                            {/* Baixa por desperdício: vale pra qualquer produto —
                                o prejuízo existe mesmo em item sem controle de estoque. */}
                            <button
                              type="button"
                              onClick={() => {
                                setErroBaixa(null)
                                setOkBaixa(null)
                                setBaixaQtd('1')
                                setBaixaMotivo('')
                                setBaixaAberta(baixaAberta === prod.id ? null : prod.id)
                              }}
                              title="Registrar perda/quebra — vai pro Financeiro e sai do estoque"
                              style={{
                                padding: '6px 10px', borderRadius: 8, cursor: 'pointer',
                                fontWeight: 700, fontSize: 12, border: '1.5px solid',
                                borderColor: baixaAberta === prod.id ? '#f59e0b' : 'var(--border, #2a2a3a)',
                                background: baixaAberta === prod.id ? 'rgba(245,158,11,.15)' : 'transparent',
                                color: baixaAberta === prod.id ? '#f59e0b' : 'var(--text-muted)',
                              }}
                            >
                              Baixa
                            </button>
                            <button
                              type="button"
                              onClick={() => togglePausarProduto(prod)}
                              disabled={pausandoId === prod.id}
                              style={{
                                padding: '6px 12px', borderRadius: 8, cursor: 'pointer',
                                fontWeight: 700, fontSize: 12, border: '1.5px solid',
                                borderColor: pausado ? '#16a34a' : '#dc2626',
                                background: pausado ? 'rgba(34,197,94,.12)' : 'rgba(239,68,68,.12)',
                                color: pausado ? '#16a34a' : '#dc2626',
                              }}
                            >
                              {pausandoId === prod.id ? '...' : pausado ? 'Ativar' : 'Pausar'}
                            </button>
                          </div>
                        </div>

                        {/* Campo da entrada: quantidade que CHEGOU, e soma no saldo. */}
                        {entradaAberta === prod.id && (
                          <div style={{
                            borderTop: '1px solid var(--border, #2a2a3a)', background: 'rgba(34,197,94,.06)',
                            padding: '8px 12px', display: 'flex', flexDirection: 'column', gap: 6,
                          }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                              <span style={{ fontSize: 12, color: 'var(--text-muted)', flexShrink: 0 }}>
                                Chegou quanto?
                              </span>
                              <input
                                type="number"
                                inputMode="decimal"
                                min="0"
                                step="any"
                                autoFocus
                                value={entradaQtd}
                                onChange={e => setEntradaQtd(e.target.value)}
                                onKeyDown={e => { if (e.key === 'Enter') lancarEntradaEstoque(prod) }}
                                placeholder="0"
                                style={{
                                  width: 90, padding: '6px 8px', borderRadius: 8, fontSize: 13,
                                  border: '1px solid var(--border, #2a2a3a)', background: 'var(--bg, #0f0f1a)', color: 'var(--text)',
                                }}
                              />
                              <button
                                type="button"
                                onClick={() => lancarEntradaEstoque(prod)}
                                disabled={salvandoEntrada || !(Number(String(entradaQtd).replace(',', '.')) > 0)}
                                style={{
                                  padding: '6px 14px', borderRadius: 8, fontWeight: 800, fontSize: 12,
                                  border: '1.5px solid #16a34a', background: 'rgba(34,197,94,.15)', color: '#16a34a',
                                  cursor: salvandoEntrada ? 'wait' : 'pointer',
                                  opacity: Number(String(entradaQtd).replace(',', '.')) > 0 ? 1 : 0.5,
                                }}
                              >
                                {salvandoEntrada ? '...' : 'Dar entrada'}
                              </button>
                              <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                                tem {Number(saldoEstoque[prod.id]) || 0}
                              </span>
                            </div>
                            {erroEntrada && (
                              <div style={{ fontSize: 11.5, color: '#dc2626', fontWeight: 600 }}>{erroEntrada}</div>
                            )}
                          </div>
                        )}

                        {/* Baixa por desperdício: quantidade + motivo OBRIGATÓRIO. */}
                        {baixaAberta === prod.id && (
                          <div style={{
                            borderTop: '1px solid var(--border, #2a2a3a)', background: 'rgba(245,158,11,.07)',
                            padding: '8px 12px', display: 'flex', flexDirection: 'column', gap: 6,
                          }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                              <span style={{ fontSize: 12, color: 'var(--text-muted)', flexShrink: 0 }}>Perdeu quantos?</span>
                              {/* O foco vem PRA CÁ, não pro motivo. Estava no motivo
                                  e o número que a pessoa digitava caía lá: duas baixas
                                  do Lá em Casa (23/10) saíram com quantidade 1 e motivo
                                  "5" e "7". O select() deixa o "1" marcado, então o
                                  primeiro dígito substitui em vez de virar "17". */}
                              <input
                                type="number" inputMode="decimal" min="0" step="any"
                                autoFocus
                                onFocus={e => e.target.select()}
                                value={baixaQtd}
                                onChange={e => setBaixaQtd(e.target.value)}
                                onKeyDown={e => { if (e.key === 'Enter') lancarBaixaDesperdicio(prod) }}
                                style={{
                                  width: 70, padding: '6px 8px', borderRadius: 8, fontSize: 13,
                                  border: '1px solid var(--border, #2a2a3a)', background: 'var(--bg, #0f0f1a)', color: 'var(--text)',
                                }}
                              />
                              <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                                {fmt((Number(prod.preco_custo) > 0 ? Number(prod.preco_custo) : Number(prod.preco_venda) || 0)
                                  * (Number(String(baixaQtd).replace(',', '.')) || 0))} de prejuízo
                              </span>
                            </div>
                            <input
                              type="text"
                              value={baixaMotivo}
                              onChange={e => setBaixaMotivo(e.target.value)}
                              onKeyDown={e => { if (e.key === 'Enter') lancarBaixaDesperdicio(prod) }}
                              placeholder="O que aconteceu? (caiu e quebrou, estragou...)"
                              style={{
                                width: '100%', padding: '7px 10px', borderRadius: 8, fontSize: 13,
                                border: '1px solid var(--border, #2a2a3a)', background: 'var(--bg, #0f0f1a)', color: 'var(--text)',
                              }}
                            />
                            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                              <button
                                type="button"
                                onClick={() => lancarBaixaDesperdicio(prod)}
                                disabled={salvandoBaixa}
                                style={{
                                  padding: '6px 14px', borderRadius: 8, fontWeight: 800, fontSize: 12,
                                  border: '1.5px solid #f59e0b', background: 'rgba(245,158,11,.18)', color: '#f59e0b',
                                  cursor: salvandoBaixa ? 'wait' : 'pointer',
                                }}
                              >
                                {salvandoBaixa ? '...' : 'Dar baixa'}
                              </button>
                              <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                                vai pro Financeiro de hoje{prod.controla_estoque !== false ? ' e sai do estoque' : ''}
                              </span>
                            </div>
                            {erroBaixa && (
                              <div style={{ fontSize: 11.5, color: '#dc2626', fontWeight: 600 }}>{erroBaixa}</div>
                            )}
                          </div>
                        )}

                        {/* Mensagem verde: o atendente não precisa abrir o Financeiro pra saber que entrou. */}
                        {okBaixa?.produtoId === prod.id && (
                          <div style={{
                            borderTop: '1px solid var(--border, #2a2a3a)',
                            background: 'rgba(34,197,94,.14)', color: '#16a34a',
                            padding: '8px 12px', fontSize: 12, fontWeight: 700,
                            display: 'flex', alignItems: 'center', gap: 6,
                          }}>
                            ✓ {okBaixa.texto}
                          </div>
                        )}

                        {/* Complementos aninhados (grupos + opções) */}
                        {temComp && aberto && (
                          <div style={{ borderTop: '1px solid var(--border, #2a2a3a)', background: 'rgba(148,163,184,.05)', padding: '6px 8px 8px', display: 'flex', flexDirection: 'column', gap: 6 }}>
                            {grupos.map(g => {
                              const gPausado = g.disponivel === false
                              const qtd = g.max > 1 ? `escolha até ${g.max}` : (g.min > 0 ? 'obrigatório' : 'opcional')
                              return (
                                <div key={g.id} style={{ border: '1px solid var(--border, #2a2a3a)', borderRadius: 8, overflow: 'hidden', opacity: gPausado ? 0.6 : 1 }}>
                                  {/* Cabeçalho do grupo (subcategoria) */}
                                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, padding: '7px 10px', background: 'var(--bg, #0f0f1a)' }}>
                                    <div style={{ minWidth: 0 }}>
                                      <div style={{ fontSize: 12.5, fontWeight: 800, color: 'var(--text)' }}>
                                        {g.nome}
                                        {gPausado && <span style={{ color: '#dc2626', fontWeight: 700 }}> · Pausado</span>}
                                      </div>
                                      <div style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>
                                        {qtd} · {g.opcoes.length}
                                        {g.totalOpcoes ? ` de ${g.totalOpcoes}` : ''} {g.opcoes.length === 1 ? 'opção' : 'opções'}
                                      </div>
                                      {/* A lista compartilhada era invisível: a pessoa pausava
                                          um sabor aqui e mudava em outros produtos sem saber
                                          (CDBom, 17/10/2026). Agora a tela fala, e dá o botão
                                          pra separar na hora. */}
                                      {(usoDaLista[g.id] ?? []).length > 1 && (
                                        <div style={{ marginTop: 4, display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                                          <span
                                            title={`Também em: ${(usoDaLista[g.id] ?? []).filter(n => n !== prod.nome).join(', ')}`}
                                            style={{
                                              fontSize: 10.5, fontWeight: 700, color: '#d97706',
                                              background: 'rgba(217,119,6,.12)', border: '1px solid #d97706',
                                              borderRadius: 999, padding: '1px 7px',
                                            }}>
                                            ⚠ lista usada em {(usoDaLista[g.id] ?? []).length} produtos
                                          </span>
                                          <button
                                            type="button"
                                            onClick={() => separarListaDoProduto(prod, g)}
                                            disabled={separandoLista === g.id}
                                            title="Criar uma cópia desta lista só para este produto"
                                            style={{
                                              padding: '2px 8px', borderRadius: 999, cursor: 'pointer',
                                              fontSize: 10.5, fontWeight: 700, border: '1px solid var(--border, #2a2a3a)',
                                              background: 'transparent', color: 'var(--text-muted)',
                                            }}
                                          >
                                            {separandoLista === g.id ? '...' : 'Separar'}
                                          </button>
                                        </div>
                                      )}
                                    </div>
                                    <button
                                      type="button"
                                      onClick={() => togglePausarGrupo(prod.id, g)}
                                      disabled={pausandoId === g.id}
                                      style={{
                                        flexShrink: 0, padding: '5px 10px', borderRadius: 7, cursor: 'pointer',
                                        fontWeight: 700, fontSize: 11.5, border: '1.5px solid',
                                        borderColor: gPausado ? '#16a34a' : '#dc2626',
                                        background: gPausado ? 'rgba(34,197,94,.12)' : 'rgba(239,68,68,.12)',
                                        color: gPausado ? '#16a34a' : '#dc2626',
                                      }}
                                    >
                                      {pausandoId === g.id ? '...' : gPausado ? 'Ativar grupo' : 'Pausar grupo'}
                                    </button>
                                  </div>
                                  {/* Opções do grupo */}
                                  {g.opcoes.map(op => {
                                    const oPausado = op.disponivel === false
                                    return (
                                      <div key={op.id} style={{
                                        display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8,
                                        padding: '6px 10px', borderTop: '1px solid var(--border, #2a2a3a)', opacity: oPausado ? 0.55 : 1,
                                      }}>
                                        <div style={{ fontSize: 12, color: 'var(--text)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                          {op.nome}
                                          {Number(op.preco_adicional) > 0 && <span style={{ color: 'var(--text-muted)' }}> · +{fmt(op.preco_adicional)}</span>}
                                          {oPausado && <span style={{ color: '#dc2626', fontWeight: 700 }}> · Pausado</span>}
                                        </div>
                                        <button
                                          type="button"
                                          onClick={() => togglePausarOpcao(prod.id, g.id, op)}
                                          disabled={pausandoId === op.id}
                                          style={{
                                            flexShrink: 0, padding: '4px 10px', borderRadius: 7, cursor: 'pointer',
                                            fontWeight: 700, fontSize: 11, border: '1.5px solid',
                                            borderColor: oPausado ? '#16a34a' : '#dc2626',
                                            background: oPausado ? 'rgba(34,197,94,.12)' : 'rgba(239,68,68,.12)',
                                            color: oPausado ? '#16a34a' : '#dc2626',
                                          }}
                                        >
                                          {pausandoId === op.id ? '...' : oPausado ? 'Ativar' : 'Pausar'}
                                        </button>
                                      </div>
                                    )
                                  })}
                                </div>
                              )
                            })}
                          </div>
                        )}
                      </div>
                    )
                  })}
                  </div>
                  ))}
                </div>
              )}
              <BaixaInsumos />
            </div>
          )}
          {/* Painel: Entregadores (contagem + histórico por motoboy) */}
          {painelDireito === 'entregadores' && (() => {
            const emRota = (id) => pedidos.filter(p => p.entregador_id === id && p.status === 'saiu_entrega')
            const concluidas = (id) => entregasConcluidas.filter(p => p.entregador_id === id)

            if (entregadores.length === 0) {
              return (
                <div style={{ textAlign: 'center', color: 'var(--text-muted)', padding: 24, fontSize: 13 }}>
                  Nenhum entregador cadastrado. Cadastre em Funcionários (perfil Entregador).
                </div>
              )
            }

            // Detalhe de um entregador (histórico)
            if (entregadorSel) {
              const ent = entregadores.find(e => e.id === entregadorSel)
              const rota = emRota(entregadorSel)
              const concl = concluidas(entregadorSel).filter(p => dentroDoPeriodo(p.created_at, 'hoje'))
              const pendentes = concl.filter(p => !p.entregador_pago)
              const pagos = concl.filter(p => p.entregador_pago)
              // Ganho LÍQUIDO do motoqueiro: taxa cheia, menos o que fica com a loja
              // (um valor pras corridas do iFood, outro pras da própria loja).
              const descontos = descontosDoEntregador(ent)
              const ganho = p => ganhoDaCorrida(descontos, p)
              const somaTaxa = arr => arr.reduce((s, p) => s + ganho(p), 0)
              // ENCOSTO: valor garantido do dia, somado as corridas. Vale o do dia
              // (se o dono mexeu) ou o padrao do cadastro, este so se ele rodou hoje.
              const recEnc = encostos[entregadorSel]
              const rodouHoje = concl.length > 0 || rota.length > 0
              const encostoValor = recEnc ? recEnc.valor : (rodouHoje ? Number(ent?.entregador_encosto) || 0 : 0)
              const encostoPago = !!recEnc?.pago
              const encostoPend = (!encostoPago && encostoValor > 0) ? encostoValor : 0
              // Pagamento do CLIENTE: o motoqueiro cobrou na entrega (dinheiro/cartão)
              // ou já estava pago (PIX confirmado / iFood)?
              const pagCliente = p => {
                if (ehDividido(p)) {
                  const falta = aCobrarNaEntrega(p)
                  return { pago: falta <= 0, label: textoPagamento(p) + (partesPagamento(p).some(x => partePaga(p, x)) ? ' (PIX pago)' : '') }
                }
                const f = p.forma_pagamento
                const ehIfood = p.origem === 'ifood'
                if (f === 'dinheiro') return { pago: false, label: 'Dinheiro' + (ehIfood ? ' (via iFood)' : '') }
                if (['cartao', 'cartão', 'credito', 'debito'].includes(f)) {
                  const n = f === 'debito' ? 'Débito' : f === 'credito' ? 'Crédito' : 'Cartão'
                  return { pago: false, label: n + (ehIfood ? ' (via iFood)' : ' (maquininha)') }
                }
                if (f === 'vale') return { pago: false, label: 'Vale' + (ehIfood ? ' (via iFood)' : '') }
                // Cartão de benefício (Pluxee, Alelo, VR, Ticket): passa na maquininha na porta.
                if (['pluxee', 'alelo', 'vr', 'ticket'].includes(f)) return { pago: false, label: ({ pluxee: 'Pluxee', alelo: 'Alelo', vr: 'VR', ticket: 'Ticket' })[f] + ' (maquininha)' }
                if (f === 'pix') return (p.pix_status === 'pago' || p.mp_payment_status === 'approved') ? { pago: true, label: 'PIX pago' } : { pago: false, label: 'PIX na entrega' }
                // PIX na entrega NÃO é pedido pago: o cliente só transfere quando
                // o motoqueiro chega, e é o motoqueiro que tem que ver o
                // comprovante antes de soltar a sacola. Marcar como "pago" aqui
                // dava a entender que não havia nada a fazer na porta.
                // O dinheiro cai direto na conta da loja — por isso ele aparece
                // numa linha própria do acerto, fora do dinheiro vivo.
                if (f === 'pix_entrega') return { pago: false, label: 'PIX na entrega' }
                // iFood com forma não mapeada ("outro") = cobrar na entrega, não "pago".
                if (ehIfood && f !== 'online') return { pago: false, label: (f || 'via iFood') + ' (via iFood)' }
                return { pago: true, label: ehIfood ? 'Pago no iFood' : (f || 'Pago') }
              }
              // Em que balde do acerto este pedido cai. Mesma regra que soma as
              // linhas e que o filtro usa, pra número e lista nunca divergirem.
              const baldeDoPedido = p => {
                if (pagCliente(p).pago) return 'pago'
                const f = p.forma_pagamento
                if (f === 'dinheiro') return 'dinheiro'
                if (['cartao', 'cartão', 'credito', 'debito', 'pluxee', 'alelo', 'vr', 'ticket'].includes(f)) return 'maquina'
                if (['pix', 'pix_entrega'].includes(f)) return 'pix'
                return 'outros'
              }
              const filtrar = ps => (filtroForma ? ps.filter(p => baldeDoPedido(p) === filtroForma) : ps)
              const dataDe = p => new Date(p.created_at).toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit', year: '2-digit' })
              const agrupaPorData = arr => {
                const g = {}
                for (const p of arr) (g[dataDe(p)] ??= []).push(p)
                return Object.entries(g)
              }
              const OrderRow = (p, { pago = false, rota: ehRota = false } = {}) => {
                const pgc = pagCliente(p)
                // Taxa a pagar ao motoqueiro: laranja enquanto pendente, verde quando pago.
                // Taxa EDITADA pelo motoboy (mig 0345): valor e aviso em vermelho pra dono ver de longe.
                const rv = rotuloValorEntregador(p)
                const editada = !!rv?.editado
                const corTaxa = editada ? '#dc2626' : ehRota ? '#7c3aed' : (pago ? '#16a34a' : '#f59e0b')
                return (
                <div key={p.id} style={{ border: editada ? '1.5px solid #dc2626' : '1px solid var(--border, #2a2a3a)', borderRadius: 10, padding: '9px 11px' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                    <span style={{ fontSize: 17, fontWeight: 700, color: 'var(--text)' }}>#{p.numero_pedido ?? p.id.slice(-4).toUpperCase()}</span>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <strong style={{ fontSize: 17, color: corTaxa }}
                        title={temValorDigitado(p) ? 'Taxa da corrida do motoboy' : descontoDoPedido(descontos, p) > 0 ? `Taxa ${fmt(p.taxa_entrega)} − ${rotuloDoDesconto(p)} ${fmt(descontoDoPedido(descontos, p))}` : 'Taxa de entrega'}>{fmt(ganho(p))}</strong>
                      {/* O dono muda a taxa da corrida sem depender do motoboy (lojas com a função, antes de pagar) */}
                      {empresa?.entregador_digita_valor && !pago && (
                        <button type="button" onClick={() => setTaxaEditando(p)} title="Editar a taxa desta corrida"
                          style={{ fontSize: 14, lineHeight: 1, padding: '3px 7px', borderRadius: 8, cursor: 'pointer',
                            border: '1px solid var(--border, #444)', background: 'transparent', color: 'var(--text)' }}>✏️</button>
                      )}
                      {!ehRota && (pago
                        ? <span style={{ fontSize: 11, fontWeight: 800, color: '#16a34a', background: 'rgba(34,197,94,.14)', padding: '2px 8px', borderRadius: 20 }}>✓ Pago</span>
                        : <button type="button" onClick={() => pagarCorridas([p.id])}
                            style={{ fontSize: 11, fontWeight: 800, color: '#16a34a', background: 'rgba(34,197,94,.12)', border: '1px solid #22c55e', borderRadius: 20, padding: '2px 10px', cursor: 'pointer' }}>
                            Pagar
                          </button>)}
                    </div>
                  </div>
                  <div style={{ fontSize: 14, color: 'var(--text-muted)', marginTop: 3 }}>
                    {new Date(p.created_at).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })} · {p.cliente_nome || '—'}
                    {descontoDoPedido(descontos, p) > 0 && <span style={{ color: '#f59e0b' }}> · {rotuloDoDesconto(p)} −{fmt(descontoDoPedido(descontos, p))}</span>}
                    {rv && <span style={{ color: editada ? '#dc2626' : 'var(--text-muted)', fontWeight: editada ? 800 : 600 }}> · {rv.texto}</span>}
                    {(() => {
                      // Rota da loja até a entrega + km em linha reta (o que a taxa usa): pra conferir os km
                      const r = infoRota(empresa, p)
                      return r.url && (
                        <> · <a href={r.url} target="_blank" rel="noopener noreferrer"
                          title="Abre a rota no mapa. O número é a distância em linha reta da loja até a entrega, a que o cálculo da taxa usa."
                          style={{ color: '#7c3aed', fontWeight: 800, textDecoration: 'none' }}>
                          🗺️ Rota{r.km != null ? ` · ${textoKm(r.km)}` : ''}
                        </a></>
                      )
                    })()}
                  </div>
                  {/* Valor do pedido: laranja = cobrar na entrega; verde = já pago */}
                  <div style={{ fontSize: 12, fontWeight: 700, marginTop: 4, display: 'flex', justifyContent: 'space-between', gap: 8, color: pgc.pago ? '#16a34a' : '#f59e0b' }}>
                    <span>{pgc.pago ? '✓ Pago' : '💵 Cobrar na entrega'} · {pgc.label}</span>
                    <span>{fmt(p.total)}</span>
                  </div>
                </div>
                )
              }
              return (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  <button type="button" onClick={() => { setFiltroForma(null); setEntregadorSel(null) }}
                    style={{ alignSelf: 'flex-start', background: 'none', border: 'none', color: 'var(--primary, #a78bfa)', cursor: 'pointer', fontSize: 13, fontWeight: 700, padding: 0 }}>
                    ← Todos os entregadores
                  </button>
                  <div style={{ fontSize: 19, fontWeight: 800, color: 'var(--text)' }}>{ent?.nome || 'Entregador'} <span style={{ fontSize: 12, fontWeight: 700, color: '#7c3aed' }}>· hoje</span></div>
                  <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                    Histórico completo (7/30 dias, tudo) em <b>Vendas → Entregadores</b>.
                  </div>
                  {/* Cada card de forma de recebimento TAMBEM e filtro: tocar
                      deixa na lista so as corridas daquela forma, tocar de novo
                      volta tudo. Os numeros ja estavam na tela, faltava poder
                      chegar nas corridas por tras deles.
                      `flexWrap`: em tela estreita descem de linha em vez de
                      espremer o valor. */}
                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                    {(() => {
                      const naoPago = concl.filter(p => !pagCliente(p).pago)
                      const soma = ps => ps.reduce((s, p) => s + (Number(p.total) || 0), 0)
                      const porBalde = b => soma(naoPago.filter(p => baldeDoPedido(p) === b))
                      // ACERTO FINAL: a taxa que a loja deve MENOS o dinheiro que
                      // ele já tem na mão. Era a conta que sobrava pra cabeça do
                      // dono — ele via "a receber 108" e "em dinheiro 59" e tinha
                      // que subtrair na hora de pagar.
                      const emDinheiro = porBalde('dinheiro')
                      const acerto = somaTaxa(pendentes) + encostoPend - emDinheiro
                      const cards = [
                        // Verde: e o que a LOJA deve pagar pro motoqueiro (corridas + encosto).
                        ['A receber', fmt(somaTaxa(pendentes) + encostoPend), '#16a34a', null],
                        ['Pago', fmt(somaTaxa(pagos) + (encostoPago ? encostoValor : 0)), 'var(--text-muted)', null],
                        ['Encosto', fmt(encostoValor) + (encostoPago ? ' ✓' : ''), '#16a34a', '__encosto'],
                        ['Em dinheiro', fmt(emDinheiro), '#0ea5e9', 'dinheiro'],
                        ['Maquineta', fmt(porBalde('maquina')), '#8b5cf6', 'maquina'],
                        ['PIX', fmt(porBalde('pix')), '#0891b2', 'pix'],
                        ['Em rota', rota.length, '#7c3aed', null],
                      ]
                      if (pendentes.length > 0 || encostoPend > 0) {
                        cards.push([
                          acerto >= 0 ? 'Pagar a ele ✓' : 'Ele devolve ✓',
                          fmt(Math.abs(acerto)),
                          acerto >= 0 ? '#16a34a' : '#0ea5e9',
                          '__acertar',
                        ])
                      }
                      const outros = porBalde('outros')
                      if (outros > 0.004) cards.splice(6, 0, ['Outras formas', fmt(outros), '#f59e0b', 'outros'])
                      return cards.map(([lab, val, cor, balde]) => {
                        const ativo = balde && filtroForma === balde
                        const acertarAqui = balde === '__acertar'
                        const dentro = (
                          <>
                            <div style={{ fontSize: 24, fontWeight: 800, color: cor, lineHeight: 1.15 }}>{val}</div>
                            <div style={{ fontSize: 13.5, color: acertarAqui ? cor : 'var(--text-muted)', fontWeight: acertarAqui ? 700 : 500, marginTop: 3 }}>{lab}{ativo ? ' ✕' : ''}</div>
                          </>
                        )
                        const base = {
                          flex: '1 1 125px', textAlign: 'center', borderRadius: 10, padding: '12px 8px',
                          border: `${acertarAqui ? 2 : 1}px solid ${ativo || acertarAqui ? cor : 'var(--border, #2a2a3a)'}`,
                          background: ativo ? 'rgba(14,165,233,.14)' : acertarAqui ? 'rgba(22,163,74,.10)' : 'transparent',
                        }
                        if (!balde) return <div key={lab} style={base}>{dentro}</div>
                        // Encosto: toque pra lançar/mudar o valor de HOJE (some depois de pago).
                        if (balde === '__encosto') {
                          return (
                            <button key={lab} type="button" style={{ ...base, cursor: encostoPago ? 'default' : 'pointer', font: 'inherit' }}
                              title={encostoPago ? 'Encosto de hoje já pago' : 'Valor garantido do dia, somado às corridas. Toque pra mudar.'}
                              onClick={() => { if (!encostoPago) editarEncosto(ent, encostoValor) }}>
                              {dentro}
                            </button>
                          )
                        }
                        // O card do acerto não filtra: ele FECHA a conta do dia.
                        // Com confirmação porque marca tudo de uma vez e não tem
                        // desfazer — um toque errado no meio do movimento apagaria
                        // a dívida inteira sem ninguém ver.
                        if (acertarAqui) {
                          const ids = pendentes.map(p => p.id)
                          return (
                            <button key={lab} type="button" style={{ ...base, cursor: 'pointer', font: 'inherit' }}
                              title={`Marcar as ${ids.length} corridas como pagas`}
                              onClick={() => setAcertoAberto({
                                nome: ent?.nome || 'o entregador',
                                ids,
                                aReceber: somaTaxa(pendentes) + encostoPend,
                                encosto: encostoPend,
                                entregadorId: entregadorSel,
                                emDinheiro,
                              })}>
                              {dentro}
                            </button>
                          )
                        }
                        return (
                          <button key={lab} type="button" style={{ ...base, cursor: 'pointer', font: 'inherit' }}
                            title={ativo ? 'Mostrar todas de novo' : `Ver só as corridas de ${lab}`}
                            onClick={() => setFiltroForma(ativo ? null : balde)}>
                            {dentro}
                          </button>
                        )
                      })
                    })()}
                  </div>

                  {/* Desconto que a loja fica por corrida — uma faixa pro iFood, outra pra loja */}
                  {[['iFood', descontos.ifood, concl.filter(p => p.origem === 'ifood')],
                    ['loja', descontos.loja, concl.filter(p => p.origem !== 'ifood')]].map(([rot, d, ps]) => (
                    d && ps.length > 0 ? (
                      <div key={rot} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', background: 'rgba(245,158,11,.12)', border: '1.5px solid #f59e0b', borderRadius: 10, padding: '9px 12px', fontSize: 12.5, color: 'var(--text-muted)' }}>
                        <span>💰 Desconto da loja ({rot}): {ps.length} × {d.pct ? `${textoDoDesconto(d)} da taxa` : textoDoDesconto(d)}</span>
                        <strong style={{ color: '#f59e0b', fontSize: 14 }}>{fmt(ps.reduce((s, p) => s + descontoDoPedido(descontos, p), 0))}</strong>
                      </div>
                    ) : null
                  ))}

                  {rota.length > 0 && (
                    <>
                      <div style={{ fontSize: 12, fontWeight: 700, color: 'var(--text-muted)', marginTop: 4 }}>Em rota agora</div>
                      {rota.map(p => OrderRow(p, { rota: true }))}
                    </>
                  )}

                  {/* Com filtro ligado as listas encolhem; sem este aviso o dono
                      acha que sumiu corrida. Clicar aqui destrava. */}
                  {filtroForma && (
                    <button type="button" onClick={() => setFiltroForma(null)}
                      style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, width: '100%', cursor: 'pointer', border: '1px solid #0ea5e9', background: 'rgba(14,165,233,.12)', color: 'var(--text)', borderRadius: 8, padding: '7px 10px', fontSize: 12, fontWeight: 700, font: 'inherit' }}>
                      <span>Mostrando só: {({ dinheiro: '💵 Dinheiro', maquina: '💳 Maquineta / cartão', pix: '📲 PIX na entrega', outros: '🎫 Outras formas' })[filtroForma]}</span>
                      <span style={{ color: '#0ea5e9', fontWeight: 800 }}>✕ limpar</span>
                    </button>
                  )}

                  {/* A PAGAR (pendentes por data) */}
                  <div style={{ fontSize: 17, fontWeight: 800, color: '#f59e0b', marginTop: 8 }}>
                    A pagar · {fmt(somaTaxa(filtrar(pendentes)))}
                  </div>
                  {filtrar(pendentes).length === 0
                    ? <div style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>{filtroForma ? 'Nenhuma corrida a pagar nessa forma.' : 'Tudo acertado. 🎉'}</div>
                    : agrupaPorData(filtrar(pendentes)).map(([data, ps]) => (
                      <div key={data} style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 2 }}>
                          <span style={{ fontSize: 14, fontWeight: 700, color: 'var(--text-muted)' }}>{data} · {ps.length} corrida{ps.length > 1 ? 's' : ''} · {fmt(somaTaxa(ps))}</span>
                          <button type="button" onClick={() => pagarCorridas(ps.map(p => p.id))}
                            style={{ fontSize: 11, fontWeight: 800, color: '#fff', background: '#16a34a', border: 'none', borderRadius: 20, padding: '3px 12px', cursor: 'pointer' }}>
                            Pagar todas
                          </button>
                        </div>
                        {ps.map(p => OrderRow(p, { pago: false }))}
                      </div>
                    ))}

                  {/* PAGAS (por data) */}
                  <div style={{ fontSize: 17, fontWeight: 800, color: '#16a34a', marginTop: 12 }}>
                    Pagas · {fmt(somaTaxa(filtrar(pagos)))}
                  </div>
                  {filtrar(pagos).length === 0
                    ? <div style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>{filtroForma ? 'Nenhuma corrida paga nessa forma.' : 'Nenhuma corrida paga ainda.'}</div>
                    : agrupaPorData(filtrar(pagos)).map(([data, ps]) => (
                      <div key={data} style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                        <div style={{ fontSize: 14, fontWeight: 700, color: 'var(--text-muted)', marginTop: 2 }}>{data} · {ps.length} corrida{ps.length > 1 ? 's' : ''} · {fmt(somaTaxa(ps))}</div>
                        {ps.map(p => OrderRow(p, { pago: true }))}
                      </div>
                    ))}
                </div>
              )
            }

            // Lista de todos os entregadores com os números
            const totRota = entregadores.reduce((s, e) => s + emRota(e.id).length, 0)
            const totConcl = entregadores.reduce((s, e) => s + concluidas(e.id).filter(p => dentroDoPeriodo(p.created_at, 'hoje')).length, 0)
            return (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                {/* Total de TODOS os entregadores (hoje) */}
                <div style={{ border: '2px solid #7c3aed', borderRadius: 12, padding: '12px 14px', background: 'rgba(124,58,237,.08)' }}>
                  <div style={{ fontSize: 13, fontWeight: 800, color: 'var(--text)', marginBottom: 8 }}>📊 Todos os entregadores — hoje</div>
                  <div style={{ display: 'flex', gap: 6 }}>
                    <span style={{ flex: 1, textAlign: 'center', fontSize: 12, padding: '4px 0', borderRadius: 8, background: 'rgba(124,58,237,.15)', color: '#7c3aed', fontWeight: 700 }}>Rota {totRota}</span>
                    <span style={{ flex: 1, textAlign: 'center', fontSize: 12, padding: '4px 0', borderRadius: 8, background: 'rgba(34,197,94,.14)', color: '#16a34a', fontWeight: 700 }}>Concl. {totConcl}</span>
                    <span style={{ flex: 1, textAlign: 'center', fontSize: 12, padding: '4px 0', borderRadius: 8, background: 'var(--border, #2a2a3a)', color: 'var(--text)', fontWeight: 800 }}>Total {totRota + totConcl}</span>
                  </div>
                </div>
                {(() => {
                  // SÓ QUEM ESTÁ RODANDO HOJE.
                  //
                  // A lista trazia o cadastro inteiro, e loja que já teve dez
                  // entregadores mostrava dez — nove deles zerados. No meio do
                  // movimento o dono rolava a tela atrás de quem está com pedido
                  // na mão e passava por um monte de nome parado.
                  //
                  // Entra quem concluiu alguma entrega hoje OU está com pedido
                  // em rota agora. O "em rota" conta junto de propósito: quem
                  // saiu com a primeira entrega ainda está zerado em concluídas,
                  // e some justo na hora em que precisa ser acompanhado.
                  const doDia = entregadores
                    .map(e => ({
                      e,
                      r: emRota(e.id).length,
                      // No gestor o resumo é só do DIA (histórico completo fica em Vendas → Entregadores)
                      c: concluidas(e.id).filter(p => dentroDoPeriodo(p.created_at, 'hoje')).length,
                    }))
                    .filter(x => x.r > 0 || x.c > 0)

                  if (!doDia.length) {
                    return (
                      <div style={{ border: '1px dashed var(--border, #2a2a3a)', borderRadius: 12, padding: '16px 14px', textAlign: 'center', fontSize: 13, color: 'var(--text-muted)' }}>
                        Nenhum entregador rodou hoje ainda. 🛵<br />
                        <span style={{ fontSize: 12 }}>Assim que alguém sair com um pedido, ele aparece aqui.</span>
                      </div>
                    )
                  }

                  return doDia.map(({ e, r, c }) => (
                    <button key={e.id} type="button" onClick={() => { setFiltroForma(null); setEntregadorSel(e.id) }}
                      style={{ textAlign: 'left', cursor: 'pointer', border: '1px solid var(--border, #2a2a3a)', borderRadius: 12, padding: '12px 14px', background: 'transparent' }}>
                      <div style={{ fontSize: 14, fontWeight: 700, color: 'var(--text)', marginBottom: 8 }}>🛵 {e.nome || 'Entregador'}</div>
                      <PosicaoDoEntregador
                        pos={posEntregadores[e.id]}
                        agora={posAgora}
                        onAbrir={() => setMapaEntregador({
                          entregador: e,
                          pos: posEntregadores[e.id],
                          paradas: emRota(e.id),
                        })}
                      />
                      <div style={{ display: 'flex', gap: 6 }}>
                        <span style={{ flex: 1, textAlign: 'center', fontSize: 12, padding: '4px 0', borderRadius: 8, background: 'rgba(124,58,237,.15)', color: '#7c3aed', fontWeight: 700 }}>Rota {r}</span>
                        <span style={{ flex: 1, textAlign: 'center', fontSize: 12, padding: '4px 0', borderRadius: 8, background: 'rgba(34,197,94,.14)', color: '#16a34a', fontWeight: 700 }}>Concl. {c}</span>
                        <span style={{ flex: 1, textAlign: 'center', fontSize: 12, padding: '4px 0', borderRadius: 8, background: 'var(--border, #2a2a3a)', color: 'var(--text)', fontWeight: 700 }}>Total {r + c}</span>
                      </div>
                    </button>
                  ))
                })()}

                {/* O mapa fica DEPOIS da lista: quem abre o painel quer ver os
                    números primeiro; o mapa é pra decidir o próximo despacho.
                    E só monta quando clicam — ver o comentário de `mapaAberto`. */}
                {mapaAberto ? (
                  <>
                    <MapaDosEntregadores
                      entregadores={entregadores}
                      posicoes={posEntregadores}
                      paradasDe={emRota}
                      empresa={empresa}
                      agora={posAgora}
                    />
                    <button type="button" onClick={() => setMapaAberto(false)}
                      style={{ border: '1px solid var(--border, #2a2a3a)', background: 'transparent', color: 'var(--text-muted)', borderRadius: 10, padding: '9px 12px', cursor: 'pointer', fontSize: 12.5, fontWeight: 700 }}>
                      Fechar o mapa
                    </button>
                  </>
                ) : (
                  <button type="button" onClick={() => setMapaAberto(true)}
                    style={{ border: '1px solid #7c3aed', background: 'rgba(124,58,237,.10)', color: '#7c3aed', borderRadius: 12, padding: '13px 14px', cursor: 'pointer', fontSize: 13.5, fontWeight: 800 }}>
                    🗺️ Ver o mapa dos motoboys
                    <div style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--text-muted)', marginTop: 3 }}>
                      {Object.keys(posEntregadores).length} de {entregadores.length} mandando posição
                    </div>
                  </button>
                )}
              </div>
            )
          })()}
        </aside>
      )}

      {/* ── Sacola do atendente, COLADA na gaveta de mensagens ──
           Fica à esquerda dela: a conversa continua inteira na tela e ele
           monta o pedido olhando o que o cliente escreveu. ── */}
      {telaGrande && painelDireito === 'chat' && threadAberta && sacolaLateral && (
        <aside style={{
          position: 'fixed', top: 60, bottom: 0, zIndex: 39,
          right: 'calc(min(46vw, calc(100vw - 80px)) + 56px)',
          // Larga o bastante pras duas colunas do + Vender (produtos | venda)
          // respirarem — espremida, a coluna da venda ficava com o botão de
          // pagamento quebrando em três linhas. No celular essa coluna nem
          // existe: lá continua a gaveta da sacola.
          // Depois que o atendente arrasta a borda, manda a largura dele.
          width: larguraSacola ? `${larguraSacola}px` : 'min(580px, 40vw)',
          background: 'var(--surface, #16161f)', borderLeft: '1px solid var(--border, #2a2a3a)',
          boxShadow: '-8px 0 24px rgba(0,0,0,.25)', overflowY: 'auto', padding: 18,
        }}>
          {/* ALÇA DE ARRASTAR (borda esquerda).
              Fica fixa (não rola junto com o conteúdo) e é fininha, mas a área
              que pega o mouse é maior que o risco que aparece — alça de 1px é
              alça que ninguém acerta. */}
          <div
            className="pp-alca-sacola"
            onPointerDown={comecarArrastoSacola}
            onPointerMove={arrastarSacola}
            onPointerUp={soltarSacola}
            onPointerCancel={soltarSacola}
            onDoubleClick={resetarLarguraSacola}
            title="Arraste para mudar a largura (dois cliques volta ao normal)"
            style={{
              position: 'fixed', top: 60, bottom: 0, width: 12, marginLeft: -19,
              cursor: 'col-resize', zIndex: 2, touchAction: 'none',
              display: 'flex', alignItems: 'center', justifyContent: 'center',
            }}
          >
            <i />
          </div>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 }}>
            <h3 style={{ margin: 0, fontSize: 15, fontWeight: 800, color: 'var(--text)' }}>
              🛒 Sacola do cliente
            </h3>
            <button type="button" onClick={() => setSacolaLateral(false)} aria-label="Fechar"
              style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-muted)', fontSize: 22, lineHeight: 1 }}>
              ×
            </button>
          </div>

          {/* Duas etapas, duas abas. Empilhado, o endereço e a forma de
              pagamento moravam embaixo da sacola: mexer numa quantidade no meio
              da conversa virava rolar a coluna inteira, e o formulário de
              fechamento ficava na frente o tempo todo sem ter nada a ver com o
              que estava sendo conversado. Montar é uma coisa; fechar é outra, e
              só acontece no fim.

              Só o `display` muda: desmontar o "Fechar" apagaria o que já foi
              digitado (número da casa, troco) a cada ida e volta. */}
          {/* NO COMPUTADOR, A SACOLA DO CHAT É O + VENDER (25/10/2026).
              Era uma tela parecida mas diferente: outro jeito de buscar
              produto, outro formulário de endereço, outro botão de fechar — e
              o atendente tinha que aprender as duas. Agora é a MESMA tela, com
              o cliente da conversa já preenchido, e a conversa continua do
              lado pra ele ler e responder enquanto monta. */}
          <ModalVenda
            key={threadAberta?.cliente_ref}
            embutido
            empresa={empresa}
            prefill={{
              telefone: threadAberta?.cliente_ref ?? '',
              nome: threadAberta?.cliente_nome ?? '',
              rua: enderecoRobo?.rua ?? '',
              numero: enderecoRobo?.numero ?? '',
              bairro: enderecoRobo?.bairro ?? '',
              cidade: enderecoRobo?.cidade ?? '',
              cep: enderecoRobo?.cep ?? '',
            }}
            onEnviarCategoria={enviarListaDaCategoria}
            onEnviarLista={enviarListaDeSabores}
            enviandoLista={enviandoLista}
            onFechar={() => setSacolaLateral(false)}
            onCriado={() => { carregarPedidos(); setSacolaLateral(false) }}
          />
        </aside>
      )}

      {/* ── Barra de ações do gestor. No computador fica na lateral direita;
           no celular o CSS vira barra INFERIOR, que é onde o polegar alcança
           (ver .pp-rail em PainelPedidos.css). ── */}
      <nav className="pp-rail" style={{
        position: 'fixed', top: 60, right: 0, bottom: 0, width: 56, zIndex: 40,
        background: 'var(--surface, #16161f)', borderLeft: '1px solid var(--border, #2a2a3a)',
        display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 6, padding: '10px 0',
      }}>
        {/* O Caixa mostra o dinheiro do dia: fica so pra quem ja tem o
            Financeiro (admin/vendedor). Garcom e cozinheiro nao veem o botao —
            e `fechar_caixa` tambem recusa os dois no banco. */}
        {RIGHTBAR_BOTOES.filter(b => (!b.soFinanceiro || podeFinanceiro) && !(semDelivery && b.id === 'entregadores')).map(b => {
          // Mesas e Caixa sao a MESMA gaveta em abas diferentes, entao quem
          // acende e a aba que esta na tela — senao os dois acendem juntos.
          const ativo = b.abreSalao
            ? (painelDireito === 'salao' && subAbaSalao === b.abreSalao)
            : b.id === 'salao'
              ? (painelDireito === 'salao' && subAbaSalao !== 'caixa')
              : painelDireito === b.id
          return (
            <button key={b.id} type="button" title={b.label}
              onClick={() => {
                if (b.abrePortal) { marcarPortalNoGestor(true); window.location.assign('/'); return }
                if (!b.abreSalao) { setPainelDireito(prev => prev === b.id ? null : b.id); return }
                // Atalho: abre a gaveta de Mesas ja na aba certa. Clicar de
                // novo fecha, igual aos outros botoes.
                if (ativo) { setPainelDireito(null); return }
                setSubAbaSalao(b.abreSalao)
                setPainelDireito('salao')
              }}
              style={{
                position: 'relative',
                width: 44, height: 48, borderRadius: 10, cursor: 'pointer',
                display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 3,
                border: `1px solid ${ativo ? 'var(--primary, #7c3aed)' : 'transparent'}`,
                background: ativo ? 'rgba(124,58,237,.15)' : 'transparent',
                color: ativo ? 'var(--primary, #a78bfa)' : 'var(--text-muted, #9aa0b5)',
              }}>
              {b.icon}
              <span style={{ fontSize: 8, fontWeight: 700, letterSpacing: '.02em' }}>{b.label}</span>
              {/* Chamado de atendente é ALARME, não recado: ganha sino e pisca.
                  Mensagem comum é só o número. */}
              {b.id === 'chat' && (chatNaoLidas + chamados.length) > 0 && (
                <span className={chamados.length ? 'pp-sino-alerta' : undefined} style={{
                  position: 'absolute', top: 2, right: 2, minWidth: 16, height: 16, borderRadius: 8,
                  background: '#dc2626', color: '#fff', fontSize: 10, fontWeight: 800,
                  display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 1, padding: '0 4px',
                }}>
                  {chamados.length > 0 && <span style={{ fontSize: 9 }}>🔔</span>}
                  {chatNaoLidas + chamados.length}
                </span>
              )}
            </button>
          )
        })}

        {/* Mudo do gestor: cala a campainha de pedido, a de alteração E o bipe
            de chamado do WhatsApp (a loja pediu silêncio de verdade, 15/09).
            Ficava só dentro de Impressora, e ninguém achava.
            Desligado fica vermelho, pra ninguém esquecer a loja muda. */}
        <button type="button" onClick={toggleSom}
          title={somAtivo ? 'Som ligado: pedidos e WhatsApp (clique pra silenciar)' : 'Som SILENCIADO: pedidos e WhatsApp (clique pra ligar)'}
          aria-pressed={!somAtivo}
          style={{
            marginTop: 'auto',
            width: 44, height: 48, borderRadius: 10, cursor: 'pointer',
            display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 3,
            border: `1px solid ${somAtivo ? 'transparent' : '#dc2626'}`,
            background: somAtivo ? 'transparent' : 'rgba(220,38,38,.12)',
            color: somAtivo ? 'var(--text-muted, #9aa0b5)' : '#dc2626',
          }}>
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/>
            <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/>
            {!somAtivo && <line x1="2" y1="2" x2="22" y2="22"/>}
          </svg>
          <span style={{ fontSize: 8, fontWeight: 700, letterSpacing: '.02em' }}>{somAtivo ? 'Som' : 'Mudo'}</span>
        </button>
        {somTravado && somAtivo && (
          <button type="button" onClick={() => { prepararSom(); setSomTravado(somBloqueado()) }}
            style={{ position: 'fixed', top: 8, left: 8, right: 70, zIndex: 9999, padding: '12px 14px', borderRadius: 12,
              border: 'none', background: '#dc2626', color: '#fff', fontWeight: 800, fontSize: 15, cursor: 'pointer',
              boxShadow: '0 6px 20px rgba(0,0,0,.35)' }}>
            🔔 Toque aqui para LIGAR O SOM dos pedidos
          </button>
        )}
        {papelPendente.length > 0 && (
          <button type="button" onClick={imprimirPendentesAgora}
            style={{ position: 'fixed', top: somTravado && somAtivo ? 68 : 8, left: 8, right: 70, zIndex: 9999, padding: '12px 14px',
              borderRadius: 12, border: 'none', background: '#dc2626', color: '#fff', fontWeight: 800, fontSize: 15,
              cursor: 'pointer', boxShadow: '0 6px 20px rgba(0,0,0,.35)' }}>
            🖨️ Impressora desligada — {papelPendente.length} pedido(s) sem papel. Toque para imprimir
          </button>
        )}
      </nav>

      {/* ── MESAS / SALÃO em painel. Cobre da esquerda até ANTES da barra de menu
           da direita (56px), pra ela continuar acessível. "← Pedidos" volta pro grid. ── */}
      {painelDireito === 'salao' && (
        <div className="pp-salao" style={{
          position: 'fixed', top: 0, left: 0, right: 56, bottom: 0, zIndex: 60,
          background: 'var(--bg, #0f1420)', display: 'flex', flexDirection: 'column',
        }}>
          {/* Sub-abas + voltar: tudo do salão no mesmo canto. No celular vira
              uma faixa só, que rola na horizontal (ver .pp-salao-tabs no CSS). */}
          <div className="pp-salao-tabs" style={{
            display: 'flex', gap: 6, padding: '10px 14px', flexWrap: 'wrap', alignItems: 'center',
            borderBottom: '1px solid var(--border, #2a2a3a)', background: 'var(--surface, #16161f)',
          }}>
            <button type="button" onClick={() => setPainelDireito(null)}
              style={{
                padding: '7px 14px', borderRadius: 9, fontWeight: 800, fontSize: 13, cursor: 'pointer',
                border: '1.5px solid var(--primary, #7c3aed)', background: 'var(--primary, #7c3aed)', color: '#fff',
              }}>
              <span className="pp-rot-longo">← Pedidos</span>
              <span className="pp-rot-curto">←</span>
            </button>
            <span className="pp-rot-longo" style={{ fontWeight: 800, fontSize: 15, margin: '0 8px' }}>🍽️ Salão</span>
            {[
              // `curto` é o que aparece no celular: com o nome inteiro os botões
              // não cabiam na tela e "Histórico" ficava escondido fora da borda.
              { id: 'salao', label: 'Salão / Mesas', curto: '🍽️ Mesas' },
              // A Cozinha estava só no portal (/presencial/cozinha). Quem fica no
              // celular preso na impressora tinha que SAIR do gestor pra marcar
              // pronto e voltar pra imprimir — e nesse vai-e-volta saía comanda
              // sem imprimir. Agora é a mesma tela, aqui dentro.
              // O número é o que falta preparar. Sem ele, quem está no Salão não
              // vê a cozinha encher — e a ideia toda é não precisar ficar
              // trocando de tela pra saber.
              { id: 'cozinha', label: '👨‍🍳 Cozinha', curto: '👨‍🍳 Cozinha', count: itensNaCozinha },
              { id: 'caixa', label: '💵 Caixa', curto: '💵 Caixa' },
              { id: 'historico', label: 'Histórico', curto: 'Histórico' },
              { id: 'reservas', label: 'Reservas', curto: 'Reservas' },
              { id: 'mesas', label: 'Configurar mesas', curto: '⚙️ Config.' },
            ].map(t => (
              <button key={t.id} type="button" onClick={() => setSubAbaSalao(t.id)}
                style={{
                  padding: '7px 14px', borderRadius: 9, fontWeight: 700, fontSize: 13, cursor: 'pointer',
                  border: `1.5px solid ${subAbaSalao === t.id ? 'var(--primary, #7c3aed)' : 'var(--border, #2a2a3a)'}`,
                  background: subAbaSalao === t.id ? 'rgba(124,58,237,.15)' : 'transparent',
                  color: subAbaSalao === t.id ? 'var(--primary, #a78bfa)' : 'var(--text)',
                }}>
                <span className="pp-rot-longo">{t.label}</span>
                <span className="pp-rot-curto">{t.curto}</span>
                {t.count > 0 && (
                  <span style={{ marginLeft: 6, fontSize: 11, fontWeight: 900, padding: '1px 7px',
                    borderRadius: 999, background: '#f59e0b', color: '#1a1200' }}>{t.count}</span>
                )}
              </button>
            ))}
          </div>
          {/* Conteúdo da sub-aba */}
          <div className="pp-salao-body" style={{ flex: 1, overflow: 'auto' }}>
            {subAbaSalao === 'salao' && <PresencialSalao />}
            {subAbaSalao === 'cozinha' && <PresencialCozinha embutido />}
            {subAbaSalao === 'caixa' && <Caixa />}
            {subAbaSalao === 'historico' && <PresencialHistorico />}
            {subAbaSalao === 'reservas' && <PresencialReservas />}
            {subAbaSalao === 'mesas' && <PresencialMesas />}
          </div>
        </div>
      )}

      {/* Confirmação no visual do sistema (useConfirmar). Fica na raiz pra
          aparecer por cima de qualquer painel aberto. */}
      {avisoConfirmar}

      <ModalAcertoEntregador
        dados={acertoAberto}
        onFechar={() => setAcertoAberto(null)}
        onConfirmar={fecharAcertoEntregador}
      />

      <ModalTrocaPagamento
        pedido={trocaPag}
        onFechar={() => setTrocaPag(null)}
        onSalvar={salvarTrocaPagamento}
        saldoAtivo={!!empresa?.saldo_cliente_ativo}
      />
      <ModalDesconto
        pedido={descontoPed}
        onFechar={() => setDescontoPed(null)}
        onSalvar={salvarDesconto}
      />
    </div>
  )
}
