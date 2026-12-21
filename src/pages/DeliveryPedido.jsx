import { prepararPedirDeNovo } from '../lib/refazerPedido'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { supabase } from '../lib/supabaseClient'
import { rotuloAgendado } from '../lib/agendamento'
import { partesPagamento, ehDividido, temPixOnline, textoPagamento, nomeForma } from '../lib/pagamentoPartes'
import { iniciarTags, registrarCompra } from '../lib/tracking'
import AvisoCookies from '../components/AvisoCookies'
import { pollVisivel } from '../utils/pollVisivel'
import 'leaflet/dist/leaflet.css'
import './DeliveryPedido.css'

const STATUS_STEPS = [
  { key: 'aguardando',   label: 'Aguardando confirmação', icon: IconClock },
  { key: 'confirmado',   label: 'Confirmado',             icon: IconCheck },
  { key: 'em_preparo',   label: 'Em preparo',             icon: IconChef },
  { key: 'saiu',         label: 'Saiu para entrega',      icon: IconMoto },
  { key: 'entregue',     label: 'Entregue',               icon: IconParty },
]

function iconProps() {
  return { width: 20, height: 20, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round' }
}

function IconClock() {
  return <svg {...iconProps()}><circle cx="12" cy="12" r="10" /><path d="M12 6v6l4 2" /></svg>
}

function IconCheck() {
  return <svg {...iconProps()}><polyline points="20 6 9 17 4 12" /></svg>
}

function IconChef() {
  return <svg {...iconProps()}><path d="M6 13.87A4 4 0 0 1 7.41 6a5.11 5.11 0 0 1 1.05-1.54 5 5 0 0 1 7.08 0A5.11 5.11 0 0 1 16.59 6 4 4 0 0 1 18 13.87V21H6v-7.13z" /><line x1="6" y1="17" x2="18" y2="17" /></svg>
}

function IconMoto() {
  return <svg {...iconProps()}><circle cx="5" cy="17" r="3" /><circle cx="19" cy="17" r="3" /><path d="M8 17h8M5 14l2-7h8l3 7" /><path d="M13 7l1-4h3" /></svg>
}

function IconParty() {
  return <svg {...iconProps()}><path d="M5.8 11.3 2 22l10.7-3.79" /><path d="M4 3h.01M22 8h.01M15 2h.01M22 20h.01M22 2l-2.24.75a2.9 2.9 0 0 0-1.96 3.12c.1.86-.57 1.63-1.45 1.63h-.38c-.86 0-1.6.6-1.76 1.44L14 10" /><path d="M22 13l-.82-.33c-.86-.34-1.82.2-1.98 1.11c-.11.7-.72 1.22-1.43 1.22H17" /><path d="M11 2l.33.82c.34.86-.2 1.82-1.11 1.98C9.52 4.9 9 5.5 9 6.2v.01" /><path d="M11 13c1.93 1.93 2.83 4.17 2 5-.83.83-3.07-.07-5-2-1.93-1.93-2.83-4.17-2-5 .83-.83 3.07.07 5 2z" /></svg>
}

function IconX() {
  return <svg {...iconProps()}><path d="M18 6 6 18M6 6l12 12" /></svg>
}

function IconStore() {
  return <svg {...iconProps()}><path d="M3 9l1-5h16l1 5" /><path d="M3 9h18v11a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9z" /><path d="M9 21V9m6 0v12" /></svg>
}

function IconRecibo() {
  return <svg {...iconProps()} width={24} height={24}><path d="M4 2v20l3-2 3 2 2-2 2 2 3-2 3 2V2l-3 2-3-2-2 2-2-2-3 2z" /><path d="M8 9h8M8 13h8" /></svg>
}

function IconCesta() {
  return <svg {...iconProps()}><path d="M5 11l4-7M19 11l-4-7" /><path d="M2 11h20l-2 9H4z" /><path d="M9 15v2M15 15v2" /></svg>
}

function IconLista() {
  return <svg {...iconProps()} width={24} height={24}><path d="M9 6h11M9 12h11M9 18h11" /><path d="M4 6h.01M4 12h.01M4 18h.01" strokeWidth={3} /></svg>
}

function IconZap() {
  return <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 2a10 10 0 0 0-8.6 15.1L2 22l5-1.3A10 10 0 1 0 12 2zm0 18.2a8.2 8.2 0 0 1-4.2-1.2l-.3-.2-3 .8.8-2.9-.2-.3A8.2 8.2 0 1 1 12 20.2zm4.5-6.1c-.2-.1-1.5-.7-1.7-.8s-.4-.1-.6.1-.7.8-.8 1-.3.2-.5.1a6.7 6.7 0 0 1-3.3-2.9c-.3-.4.3-.4.7-1.3.1-.2 0-.3 0-.4l-.8-1.8c-.2-.5-.4-.4-.6-.4h-.5a1 1 0 0 0-.7.3 3 3 0 0 0-.9 2.2 5.2 5.2 0 0 0 1.1 2.8 11.9 11.9 0 0 0 4.6 4c1.7.7 2.4.8 3.2.7a2.8 2.8 0 0 0 1.8-1.3 2.3 2.3 0 0 0 .2-1.3c-.1-.1-.2-.2-.4-.3z" /></svg>
}

function fmt(n) {
  return Number(n).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

function enderecoTexto(p) {
  return [
    [p.endereco_rua, p.endereco_numero].filter(Boolean).join(', '),
    p.endereco_bairro, p.endereco_cidade,
  ].filter(Boolean).join(', ')
}

// ── Mapa da entrega: o cliente confere (e conserta) o ponto ──────────────────
//
// Quem descobria o pino errado era o motoboy, na rua, procurando uma casa que
// não é a do pedido. O cliente é o único que sabe onde mora e era o único que
// nunca via o ponto — a tela mostrava só o texto do endereço, e o caso comum é
// justamente texto certo com pino errado (quem erra é o buscador de mapa).
//
// Aqui ele vê, arrasta se precisar, e o acerto vai direto pro link de navegação
// do entregador. A taxa não muda: o preço já foi fechado.
function MapaEntrega({ pedido, loja }) {
  const mapRef = useRef(null)
  const mapObj = useRef(null)
  const pinRef = useRef(null)
  // Ponto que está gravado no pedido agora (null = pedido antigo, sem coordenada)
  const pinInicial = pedido.endereco_lat != null && pedido.endereco_lng != null
    ? { lat: Number(pedido.endereco_lat), lng: Number(pedido.endereco_lng) }
    : null

  const [pontoSalvo, setPontoSalvo] = useState(pinInicial)
  const [centro, setCentro] = useState(pinInicial)
  const [coord, setCoord] = useState(pinInicial)
  const [buscando, setBuscando] = useState(!pinInicial)
  const [semPonto, setSemPonto] = useState(false)
  const [locLoading, setLocLoading] = useState(false)
  const [salvando, setSalvando] = useState(false)
  const [aviso, setAviso] = useState(null)     // { tipo: 'ok' | 'erro', texto }

  const encerrado = pedido.status === 'entregue' || pedido.status === 'cancelado'
  const mexeu = !!coord && (!pontoSalvo
    || Math.abs(coord.lat - pontoSalvo.lat) > 1e-7
    || Math.abs(coord.lng - pontoSalvo.lng) > 1e-7)

  // Pedido antigo (ou feito antes do mapa) não tem coordenada: procura pelo
  // texto do endereço só pra ter onde começar — e avisa que o ponto é um chute.
  useEffect(() => {
    if (pinInicial) return
    let vivo = true
    const texto = enderecoTexto(pedido)
    if (!texto) { setBuscando(false); setSemPonto(true); return }
    ;(async () => {
      try {
        const res = await fetch(
          `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(`${texto}, Brasil`)}&format=json&limit=1`,
          { headers: { 'User-Agent': 'CRM-FWC/1.0' } })
        const d = await res.json()
        if (!vivo) return
        if (d?.[0]) {
          const c = { lat: parseFloat(d[0].lat), lng: parseFloat(d[0].lon) }
          setCentro(c); setCoord(c); setSemPonto(true)
        } else { setSemPonto(true) }
      } catch { if (vivo) setSemPonto(true) }
      finally { if (vivo) setBuscando(false) }
    })()
    return () => { vivo = false }
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!centro || !mapRef.current || mapObj.current) return
    let cancelado = false
    ;(async () => {
      const L = (await import('leaflet')).default
      if (cancelado || !mapRef.current || mapObj.current) return
      // Arrasto do mapa desligado no celular: senão o dedo que tenta rolar a
      // página fica preso movendo o mapa. O pino continua arrastável.
      const travarPan = L.Browser.mobile
      const map = L.map(mapRef.current, {
        zoomControl: true, dragging: !travarPan, touchZoom: !travarPan, scrollWheelZoom: false,
      }).setView([centro.lat, centro.lng], 17)
      mapObj.current = map
      L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '© OpenStreetMap' }).addTo(map)

      const pinIcon = L.divIcon({
        html: '<div style="width:32px;height:32px;background:#ef4444;border-radius:50% 50% 50% 0;transform:rotate(-45deg);border:3px solid #fff;box-shadow:0 3px 10px rgba(0,0,0,.4);"></div>',
        className: '', iconSize: [32, 32], iconAnchor: [16, 30],
      })
      pinRef.current = L.marker([centro.lat, centro.lng], { icon: pinIcon, draggable: !encerrado }).addTo(map)
      if (!encerrado) {
        pinRef.current.on('dragend', e => { const { lat, lng } = e.target.getLatLng(); setCoord({ lat, lng }); setAviso(null) })
        map.on('click', e => { const { lat, lng } = e.latlng; pinRef.current.setLatLng([lat, lng]); setCoord({ lat, lng }); setAviso(null) })
      }
    })()
    return () => { cancelado = true; if (mapObj.current) { mapObj.current.remove(); mapObj.current = null } }
  }, [centro, encerrado])

  // A loja chega numa consulta separada, depois do mapa. Entra como marcador à
  // parte pra não refazer o mapa inteiro (e jogar fora um pino já arrastado).
  const lojaMarcada = useRef(false)
  useEffect(() => {
    if (lojaMarcada.current || !mapObj.current || !loja?.latitude || !loja?.longitude) return
    let cancelado = false
    ;(async () => {
      const L = (await import('leaflet')).default
      if (cancelado || lojaMarcada.current || !mapObj.current) return
      lojaMarcada.current = true
      const lojaIcon = L.divIcon({
        html: '<div style="width:30px;height:30px;background:#7c3aed;border-radius:50%;border:3px solid #fff;box-shadow:0 2px 8px rgba(0,0,0,.35);display:flex;align-items:center;justify-content:center;font-size:15px;">🏪</div>',
        className: '', iconSize: [30, 30], iconAnchor: [15, 15],
      })
      L.marker([Number(loja.latitude), Number(loja.longitude)], { icon: lojaIcon, interactive: false }).addTo(mapObj.current)
    })()
    return () => { cancelado = true }
  }, [loja?.latitude, loja?.longitude, centro])

  function usarMinhaLocalizacao() {
    if (!navigator.geolocation) return
    setLocLoading(true)
    navigator.geolocation.getCurrentPosition(
      pos => {
        const c = { lat: pos.coords.latitude, lng: pos.coords.longitude }
        setLocLoading(false); setCoord(c); setAviso(null)
        if (pinRef.current) pinRef.current.setLatLng([c.lat, c.lng])
        if (mapObj.current) mapObj.current.setView([c.lat, c.lng], 18)
        else setCentro(c)
      },
      () => { setLocLoading(false); setAviso({ tipo: 'erro', texto: 'Não consegui pegar sua localização. Você pode arrastar o pino à mão.' }) },
      { enableHighAccuracy: true, timeout: 10000 }
    )
  }

  async function salvar() {
    if (!coord || salvando) return
    setSalvando(true); setAviso(null)
    const { data, error } = await supabase.rpc('corrigir_pin_pedido', {
      p_pedido_id: pedido.id, p_lat: coord.lat, p_lng: coord.lng,
    })
    setSalvando(false)
    if (error || !data?.ok) {
      setAviso({ tipo: 'erro', texto: data?.erro || 'Não deu pra salvar agora. Tente de novo.' })
      return
    }
    setPontoSalvo({ lat: coord.lat, lng: coord.lng })
    setSemPonto(false)
    setAviso({ tipo: 'ok', texto: 'Ponto atualizado! O entregador já vai pelo local novo.' })
    // Avisa a loja pela conversa: o entregador pode já ter saído com o ponto
    // velho, e quem consegue chamar ele no rádio é a loja.
    if (pedido.empresa_id && pedido.cliente_telefone) {
      supabase.rpc('enviar_msg_loja', {
        p_empresa_id: pedido.empresa_id,
        p_telefone: pedido.cliente_telefone,
        p_nome: pedido.cliente_nome || '',
        p_texto: '📍 Corrigi o ponto da entrega no mapa (pedido #' + shortId(pedido.id) + ').',
      }).then(() => {}, () => {})
    }
  }

  if (buscando) {
    return (
      <section className="dpd-card">
        <h2 className="dpd-card-title">Onde vamos entregar</h2>
        <p className="dpd-mapa-hint">Carregando o mapa…</p>
      </section>
    )
  }
  if (!centro) return null

  return (
    <section className="dpd-card">
      <h2 className="dpd-card-title">Onde vamos entregar</h2>
      <p className="dpd-mapa-hint">
        {encerrado
          ? 'Este foi o ponto usado na entrega.'
          : semPonto
            ? 'Esse ponto o mapa achou sozinho pelo seu endereço — confira se é mesmo a sua casa e arraste o pino se estiver errado.'
            : 'Confira se o pino está na sua casa. Se estiver no lugar errado, arraste ele (ou toque no ponto certo) e salve.'}
      </p>

      <div ref={mapRef} className="dpd-mapa" />

      {!encerrado && (
        <div className="dpd-mapa-acoes">
          <button type="button" className="dpd-mapa-btn" onClick={usarMinhaLocalizacao} disabled={locLoading}>
            {locLoading ? 'Localizando…' : '🎯 Estou aqui agora'}
          </button>
          <button type="button" className="dpd-mapa-btn dpd-mapa-btn--salvar" onClick={salvar} disabled={!mexeu || salvando}>
            {salvando ? 'Salvando…' : mexeu ? 'Salvar ponto corrigido' : 'Ponto conferido ✓'}
          </button>
        </div>
      )}

      {aviso && (
        <p className={`dpd-mapa-aviso${aviso.tipo === 'erro' ? ' dpd-mapa-aviso--erro' : ''}`}>{aviso.texto}</p>
      )}
      {!encerrado && mexeu && !aviso && (
        <p className="dpd-mapa-aviso dpd-mapa-aviso--neutro">
          Você moveu o pino. Toque em <strong>Salvar ponto corrigido</strong> pra o entregador receber o local novo. A taxa combinada não muda.
        </p>
      )}
    </section>
  )
}

function shortId(uuid) {
  return (uuid ?? '').slice(-8).toUpperCase()
}

function paymLabel(forma) {
  if (forma === 'pix') return 'Pix'
  if (forma === 'pix_entrega') return 'Pix na entrega'
  if (forma === 'dinheiro') return 'Dinheiro'
  if (forma === 'cartao') return 'Cartão'
  if (forma === 'credito') return 'Cartão de crédito'
  if (forma === 'debito') return 'Cartão de débito'
  if (['pluxee', 'alelo', 'vr', 'ticket'].includes(forma)) return ({ pluxee: 'Pluxee', alelo: 'Alelo', vr: 'VR', ticket: 'Ticket' })[forma]
  return forma ?? '—'
}

// "Hoje · 19:15" / "17/09 · 12:00"
function diaHora(iso) {
  const d = new Date(iso)
  const hora = d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })
  const hoje = new Date()
  const mesmoDia = d.toDateString() === hoje.toDateString()
  return `${mesmoDia ? 'Hoje' : d.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' })} · ${hora}`
}

// O banco tem status que não são exatamente as chaves da timeline
// (ex: 'saiu_entrega' → passo 'saiu'; 'pronto' ainda está no preparo).
const STATUS_TO_STEP = {
  aguardando_pagamento: 'aguardando',
  aguardando: 'aguardando',
  confirmado: 'confirmado',
  em_preparo: 'em_preparo',
  pronto: 'em_preparo',
  saiu_entrega: 'saiu',
  entregue: 'entregue',
}

function statusIndex(status) {
  if (status === 'cancelado') return -1
  const chave = STATUS_TO_STEP[status] || status
  return STATUS_STEPS.findIndex(s => s.key === chave)
}

// ── Chat do cliente (loja online, sem login) com a loja ─────
// Cliente identificado pelo telefone. Acesso via RPCs SECURITY DEFINER (0047).
// Sem realtime para anon — usa polling.
function ChatLojaOnline({ empresaId, telefone, nome }) {
  const [msgs, setMsgs] = useState([])
  const [texto, setTexto] = useState('')
  const [enviando, setEnviando] = useState(false)
  const [carregando, setCarregando] = useState(true)
  const fimRef = useRef(null)

  const carregar = useCallback(async () => {
    if (!empresaId || !telefone) return
    const { data } = await supabase.rpc('listar_msgs_loja', {
      p_empresa_id: empresaId, p_telefone: telefone,
    })
    setMsgs(data || [])
    setCarregando(false)
    // marca como lidas as mensagens que a loja enviou
    if ((data || []).some(m => m.remetente === 'loja' && !m.lida_cliente)) {
      await supabase.rpc('marcar_lidas_loja', { p_empresa_id: empresaId, p_telefone: telefone })
    }
  }, [empresaId, telefone])

  useEffect(() => {
    carregar()
    return pollVisivel(carregar, 8000, 30000)
  }, [carregar])

  useEffect(() => { fimRef.current?.scrollIntoView({ block: 'end' }) }, [msgs.length])

  async function enviar() {
    const t = texto.trim()
    if (!t || enviando) return
    setEnviando(true)
    const { data, error } = await supabase.rpc('enviar_msg_loja', {
      p_empresa_id: empresaId, p_telefone: telefone, p_nome: nome || '', p_texto: t,
    })
    setEnviando(false)
    if (!error) {
      setTexto('')
      if (data) setMsgs(prev => prev.some(x => x.id === data.id) ? prev : [...prev, data])
    }
  }

  if (!telefone) return null

  return (
    <section className="dpd-card">
      <h2 className="dpd-card-title">Falar com a loja</h2>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6, maxHeight: 240, overflowY: 'auto', marginBottom: 10 }}>
        {carregando ? (
          <p style={{ fontSize: 13, color: '#94a3b8', textAlign: 'center', padding: 10 }}>Carregando...</p>
        ) : msgs.length === 0 ? (
          <p style={{ fontSize: 13, color: '#94a3b8', textAlign: 'center', padding: 10 }}>
            Alguma dúvida sobre o pedido? Mande uma mensagem para a loja.
          </p>
        ) : msgs.map(m => {
          const daLoja = m.remetente === 'loja'
          return (
            <div key={m.id} style={{ display: 'flex', justifyContent: daLoja ? 'flex-start' : 'flex-end' }}>
              <div style={{
                maxWidth: '82%', padding: '7px 11px', borderRadius: 12, fontSize: 13.5, lineHeight: 1.35,
                background: daLoja ? '#f1f5f9' : '#7c3aed',
                color: daLoja ? '#0f172a' : '#fff',
                whiteSpace: 'pre-wrap', wordBreak: 'break-word',
              }}>
                {m.texto}
                <div style={{ fontSize: 9.5, opacity: .65, marginTop: 3, textAlign: 'right' }}>
                  {new Date(m.created_at).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}
                </div>
              </div>
            </div>
          )
        })}
        <div ref={fimRef} />
      </div>
      <div style={{ display: 'flex', gap: 6 }}>
        <textarea
          value={texto}
          onChange={e => setTexto(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); enviar() } }}
          placeholder="Escreva uma mensagem..."
          rows={1}
          style={{
            flex: 1, resize: 'none', maxHeight: 90, padding: '9px 11px', borderRadius: 10,
            border: '1px solid #e2e8f0', background: '#fff', color: '#0f172a',
            fontSize: 13.5, fontFamily: 'inherit',
          }}
        />
        <button type="button" onClick={enviar} disabled={!texto.trim() || enviando}
          style={{
            flexShrink: 0, width: 42, borderRadius: 10, border: 'none', cursor: texto.trim() ? 'pointer' : 'default',
            background: texto.trim() ? '#7c3aed' : '#cbd5e1', color: '#fff',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
          }}>
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <line x1="22" y1="2" x2="11" y2="13" /><polygon points="22 2 15 22 11 13 2 9 22 2" />
          </svg>
        </button>
      </div>
    </section>
  )
}

// ── "Esqueci a Coca" (mig 0250) ─────────────────────────────────────────────
//
// O cliente mexe no pedido, mas quem decide se dá tempo é a loja: o status
// mente (raramente marcam "saiu pra entrega" na hora), então quem sabe se a
// moto já saiu é a pessoa no balcão. Por isso aqui é PEDIR, não mudar.
const ALTERAVEL = ['aguardando', 'confirmado', 'em_preparo', 'pronto']

function AlterarMeuPedido({ pedido, loja }) {
  const navigate = useNavigate()
  const [alt, setAlt] = useState(null)      // a última alteração deste pedido
  const [carregando, setCarregando] = useState(true)

  const pedidoId = pedido?.id
  const carregar = useCallback(async () => {
    if (!pedidoId) return
    const { data } = await supabase
      .from('pedido_alteracoes')
      .select('id, status, motivo_recusa, total_antes, total_depois, expira_em, created_at, valor_a_pagar, pix_qr')
      .eq('pedido_id', pedidoId)
      .order('created_at', { ascending: false })
      .limit(1).maybeSingle()
    setAlt(data ?? null)
    setCarregando(false)
  }, [pedidoId])

  useEffect(() => { carregar() }, [carregar])

  // A resposta da loja tem que chegar sozinha: o cliente fica olhando esta tela
  // esperando o "pode" ou o "não dá".
  useEffect(() => {
    if (!pedidoId) return
    const canal = supabase
      .channel(`alteracao_${pedidoId}`)
      .on('postgres_changes',
        { event: '*', schema: 'public', table: 'pedido_alteracoes', filter: `pedido_id=eq.${pedidoId}` },
        () => carregar())
      .subscribe()
    return () => { supabase.removeChannel(canal) }
  }, [pedidoId, carregar])

  if (!pedido || carregando) return null

  const pendente = alt?.status === 'pendente' && new Date(alt.expira_em) > new Date()
  // Esperando o PIX da diferença: a loja ainda NÃO sabe da mudança.
  const aguardandoPix = alt?.status === 'aguardando_pagamento' && new Date(alt.expira_em) > new Date()
  const podeMexer = ALTERAVEL.includes(pedido.status) && pedido.origem !== 'ifood'
    && !pendente && !aguardandoPix
  const caminho = loja?.slug ? `/${loja.slug}` : `/loja/${pedido.empresa_id}`

  // Nada a dizer: pedido já fechado e sem alteração nenhuma no histórico.
  if (!podeMexer && !pendente && !alt) return null

  return (
    <section className="dpd-card">
      {aguardandoPix ? (
        <>
          <h2 className="dpd-card-title">💸 Falta pagar R$ {fmt(alt.valor_a_pagar)}</h2>
          <p style={{ fontSize: 13.5, lineHeight: 1.6, margin: '4px 0 10px', opacity: .85 }}>
            É o que você juntou depois de já ter pago. <strong>A loja só recebe
            seu pedido de mudança quando esse PIX cair</strong> — e depois ela
            ainda confirma se dá tempo. Se não der, o dinheiro volta.
          </p>
          {alt.pix_qr && (
            <button className="dpd-btn-refresh"
              onClick={() => { navigator.clipboard?.writeText(alt.pix_qr); alert('Código PIX copiado!') }}>
              Copiar código PIX
            </button>
          )}
        </>
      ) : pendente ? (
        <>
          <h2 className="dpd-card-title">⏳ Esperando a loja responder</h2>
          <p style={{ fontSize: 13.5, lineHeight: 1.6, margin: '4px 0 0', opacity: .85 }}>
            Você pediu pra mudar este pedido. A loja vai confirmar se ainda dá
            tempo — se ela não responder em alguns minutos, o pedido segue como
            estava e você pode tentar de novo.
          </p>
        </>
      ) : alt?.status === 'recusada' ? (
        <>
          <h2 className="dpd-card-title">A loja não conseguiu mudar</h2>
          <p style={{ fontSize: 13.5, lineHeight: 1.6, margin: '4px 0 10px', opacity: .85 }}>
            {alt.motivo_recusa
              ? <>Motivo: <strong>{alt.motivo_recusa}</strong>.</>
              : 'O pedido já estava adiantado demais.'}
            {' '}Seu pedido continua como estava.
          </p>
          {podeMexer && (
            <button className="dpd-btn-refresh" onClick={() => navigate(`${caminho}?alterar=${pedido.id}`)}>
              Tentar de novo
            </button>
          )}
        </>
      ) : alt?.status === 'aceita' ? (
        <>
          <h2 className="dpd-card-title">✅ A loja aceitou a mudança</h2>
          <p style={{ fontSize: 13.5, lineHeight: 1.6, margin: '4px 0 10px', opacity: .85 }}>
            O resumo abaixo já está atualizado.
          </p>
          {podeMexer && (
            <button className="dpd-btn-refresh" onClick={() => navigate(`${caminho}?alterar=${pedido.id}`)}>
              Mudar de novo
            </button>
          )}
        </>
      ) : (
        <>
          <h2 className="dpd-card-title">Esqueceu alguma coisa?</h2>
          <p style={{ fontSize: 13.5, lineHeight: 1.6, margin: '4px 0 10px', opacity: .85 }}>
            Dá pra juntar mais itens ou tirar o que não quer mais — sem pagar
            entrega de novo, é a mesma viagem. A loja confirma se ainda dá tempo.
          </p>
          <button className="dpd-btn-refresh" onClick={() => navigate(`${caminho}?alterar=${pedido.id}`)}>
            ✏️ Mudar meu pedido
          </button>
        </>
      )}
    </section>
  )
}

// PIX vencido: o código foi cancelado (pix-expirar). A sacola volta (a que o
// checkout guardou no aparelho ou, se sumiu, a dos itens do pedido) e o cliente
// só finaliza de novo pra ganhar outro código.
function PixVencido({ pedido, voltarPara }) {
  function refazer() {
    prepararPedirDeNovo(pedido)
    window.location.assign(voltarPara)
  }
  return (
    <div role="alert" style={{ background: '#fee2e2', color: '#7f1d1d', border: '3px solid #dc2626', borderRadius: 14, padding: '22px 16px', textAlign: 'center' }}>
      <div style={{ fontSize: 22, fontWeight: 900, lineHeight: 1.25 }}>⛔ O tempo para pagar acabou</div>
      <p style={{ fontSize: 15, lineHeight: 1.5, margin: '10px 0 16px' }}>
        Este Pix foi cancelado, não pague mais este código.
        Faça o pedido de novo para gerar um novo copia e cola.
      </p>
      <button type="button" onClick={refazer} style={{ display: 'block', width: '100%', background: '#dc2626', color: '#fff', fontWeight: 800, fontSize: 16, border: 'none', borderRadius: 10, padding: '14px 0', cursor: 'pointer' }}>
        🔁 Pedir de novo (os mesmos itens)
      </button>
    </div>
  )
}

// Pedido que já acabou (entregue ou cancelado): "pedir a mesma coisa de novo".
// A sacola volta pronta; o cliente só confere e finaliza.
function PedirDeNovo({ pedido, voltarPara }) {
  function refazer() {
    prepararPedirDeNovo(pedido)
    window.location.assign(voltarPara)
  }
  return (
    <button type="button" onClick={refazer}
      style={{ display: 'block', width: '100%', background: 'var(--dpd-accent, #7c3aed)', color: '#fff', fontWeight: 800, fontSize: 16, border: 'none', borderRadius: 12, padding: '15px 0', cursor: 'pointer' }}>
      🔁 Pedir de novo (os mesmos itens)
    </button>
  )
}

// Prazo do PIX na tela do QR: o cliente precisa VER o tempo, e o código some
// quando ele acaba. O prazo é o do pedido (pix_expira_em).
function PrazoPix({ pedido, voltarPara, children }) {
  const expiraEm = pedido.pix_expira_em
  const minutos = Math.round((new Date(expiraEm).getTime() - new Date(pedido.created_at).getTime()) / 60000)
  const calc = () => (expiraEm ? Math.max(0, Math.ceil((new Date(expiraEm).getTime() - Date.now()) / 1000)) : null)
  const [seg, setSeg] = useState(calc)

  useEffect(() => {
    setSeg(calc())
    const t = setInterval(() => setSeg(calc()), 1000)
    return () => clearInterval(t)
  }, [expiraEm]) // eslint-disable-line react-hooks/exhaustive-deps

  if (seg === null) return children

  if (seg === 0) return <PixVencido pedido={pedido} voltarPara={voltarPara} />

  const relogio = `${String(Math.floor(seg / 60)).padStart(2, '0')}:${String(seg % 60).padStart(2, '0')}`
  const urgente = seg <= 60
  return (
    <>
      <div style={{
        background: urgente ? '#fee2e2' : '#fef3c7', color: urgente ? '#7f1d1d' : '#78350f',
        border: `3px solid ${urgente ? '#dc2626' : '#f59e0b'}`, borderRadius: 14,
        padding: '14px 12px', margin: '0 0 14px', textAlign: 'center',
      }}>
        <div style={{ fontSize: 18, fontWeight: 900, lineHeight: 1.3 }}>⏰ Você tem {minutos} minutos para pagar este Pix</div>
        <div aria-label={`Tempo restante ${relogio}`} style={{ fontSize: 52, fontWeight: 900, lineHeight: 1.1, margin: '6px 0 2px', fontVariantNumeric: 'tabular-nums' }}>
          {relogio}
        </div>
        <div style={{ fontSize: 13.5, fontWeight: 700 }}>Depois disso o pedido é cancelado.</div>
        <div style={{ fontSize: 14, fontWeight: 900, marginTop: 10, lineHeight: 1.4 }}>
          ⚠️ Seu pedido ainda NÃO está sendo preparado. Ele só começa depois que o pagamento for confirmado.
        </div>
      </div>
      {children}
    </>
  )
}

export default function DeliveryPedido() {
  const { id } = useParams()
  const navigate = useNavigate()
  const [pedido, setPedido] = useState(null)
  const [loading, setLoading] = useState(true)
  const [lastUpdate, setLastUpdate] = useState(null)
  const [pixCopied, setPixCopied] = useState(false)
  const [verItens, setVerItens] = useState(false)
  const [loja, setLoja] = useState(null) // loja onde o pedido foi feito (cabeçalho + voltar)
  // Mesmo tema que o catálogo e o checkout gravam (claro é o padrão).
  const tema = (() => {
    try { return localStorage.getItem('dloja-tema') || 'claro' } catch { return 'claro' }
  })()
  // Avaliação (pós-entrega)
  const [nota, setNota] = useState(0)
  const [hoverNota, setHoverNota] = useState(0)
  const [comentario, setComentario] = useState('')
  const [enviandoAval, setEnviandoAval] = useState(false)
  const [erroAval, setErroAval] = useState(null)

  // Cashback e indicação (mig 0177). Buscado só quando o pedido conclui — antes
  // disso não há o que mostrar, e a consulta varre indicações e carteira.
  const [cashback, setCashback] = useState(null)
  const intervalRef = useRef(null)

  const fetchPedido = async () => {
    const { data } = await supabase
      .from('pedidos_delivery')
      .select('*')
      .eq('id', id)
      .maybeSingle()
    const next = data ?? null
    if (next && (next.status === 'entregue' || next.status === 'cancelado')) {
      clearInterval(intervalRef.current)
    }
    setPedido(next)
    setLoading(false)
    setLastUpdate(new Date())
  }

  useEffect(() => {
    fetchPedido()
    // Polling de fallback a cada 30s (para casos onde Realtime não estiver disponível)
    intervalRef.current = setInterval(fetchPedido, 30_000)

    // Realtime: atualiza instantaneamente quando o status muda no painel da loja
    const channel = supabase
      .channel(`pedido_track_${id}`)
      .on(
        'postgres_changes',
        {
          event: 'UPDATE',
          schema: 'public',
          table: 'pedidos_delivery',
          filter: `id=eq.${id}`,
        },
        (payload) => {
          const updated = payload.new
          setPedido(prev => prev ? { ...prev, ...updated } : updated)
          setLastUpdate(new Date())
          if (updated.status === 'entregue' || updated.status === 'cancelado') {
            clearInterval(intervalRef.current)
          }
        }
      )
      .subscribe()

    return () => {
      clearInterval(intervalRef.current)
      channel.unsubscribe()
    }
  }, [id]) // eslint-disable-line react-hooks/exhaustive-deps

  // Busca a loja do pedido (nome/logo) para o cabeçalho e o "voltar à loja"
  useEffect(() => {
    if (!pedido?.empresa_id) return
    supabase
      .from('empresas')
      .select('id, nome, logo_url, slug, google_ads_id, google_ads_label, meta_pixel_id, chave_pix, pix_nome, telefone_contato, latitude, longitude')
      .eq('id', pedido.empresa_id)
      .maybeSingle()
      .then(({ data }) => {
        setLoja(data ?? null)
        // Quem abre o link do pedido direto (voltando do PIX, ou pelo histórico)
        // não passou pela vitrine — carrega as tags aqui também.
        iniciarTags(data)
      })
  }, [pedido?.empresa_id])

  // Conversão de compra pro Google Ads / Meta.
  //
  // Dispara aqui e não no checkout porque pedido no PIX só vale depois que o
  // Mercado Pago confirma — senão a loja otimizaria o anúncio por pedido que
  // nunca foi pago. Pedido cancelado não conta. `registrarCompra` trava por id
  // do pedido, então recarregar a página não conta a venda duas vezes.
  useEffect(() => {
    if (!pedido || !loja) return
    if (pedido.status === 'cancelado') return
    const pixPago = pedido.pix_status === 'pago' || pedido.mp_payment_status === 'approved'
    if (temPixOnline(pedido) && !pixPago) return
    registrarCompra({
      pedidoId: pedido.id,
      valor: Number(pedido.total ?? 0),
      itens: Array.isArray(pedido.itens) ? pedido.itens : [],
      loja,
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pedido?.id, pedido?.status, pedido?.pix_status, pedido?.mp_payment_status, loja])

  // Cashback e indicação (mig 0177). Só quando o pedido conclui: antes disso
  // não há o que mostrar, e a consulta varre indicações e carteira. Roda uma
  // vez — o crédito daquele pedido não muda depois de entregue.
  useEffect(() => {
    if (pedido?.status !== 'entregue' || cashback) return
    supabase.rpc('pedido_cashback', { p_pedido_id: pedido.id })
      .then(({ data }) => setCashback(data ?? null))
  }, [pedido?.id, pedido?.status, cashback])

  async function copiar(texto) {
    if (!texto) return
    try {
      await navigator.clipboard.writeText(texto)
      setPixCopied(true)
      setTimeout(() => setPixCopied(false), 3000)
    } catch {
      // Fallback para ambientes sem clipboard API
    }
  }

  const handleCopiarPix = () => copiar(pedido?.pix_copia_cola)

  async function enviarAvaliacao() {
    if (nota < 1) { setErroAval('Escolha de 1 a 5 estrelas.'); return }
    setEnviandoAval(true)
    setErroAval(null)
    const { error } = await supabase.rpc('avaliar_pedido', {
      p_pedido_id: id, p_nota: nota, p_comentario: comentario,
    })
    setEnviandoAval(false)
    if (error) { setErroAval('Não foi possível enviar. Tente de novo.'); return }
    setPedido(prev => prev ? {
      ...prev,
      avaliacao_nota: nota,
      avaliacao_comentario: comentario.trim() || null,
      avaliacao_at: new Date().toISOString(),
    } : prev)
  }

  if (loading) {
    return (
      <div className="dpd-loading">
        <div className="dpd-spinner" />
        <p>Carregando pedido...</p>
      </div>
    )
  }

  if (!pedido) {
    return (
      <div className="dpd-loading">
        <p style={{ color: '#94a3b8' }}>Pedido não encontrado.</p>
      </div>
    )
  }

  const isCancelado = pedido.status === 'cancelado'
  const activeIdx = statusIndex(pedido.status)
  const itens = Array.isArray(pedido.itens) ? pedido.itens : []

  // Conversa com a loja já com o texto pronto: o cliente só anexa o print.
  // Sem o número cadastrado o botão some — link quebrado é pior que botão
  // nenhum.
  const linkComprovante = (() => {
    const d = String(loja?.telefone_contato ?? '').replace(/\D/g, '')
    if (d.length < 10) return null
    const numero = d.startsWith('55') ? d : `55${d}`
    const msg = `Olá! Segue o comprovante do PIX do pedido #${shortId(pedido.id)} — R$ ${fmt(pedido.total)}.`
    return `https://wa.me/${numero}?text=${encodeURIComponent(msg)}`
  })()

  const retirada = (pedido.tipo_entrega || 'entrega') === 'retirada'
  const caminhoLoja = loja?.slug ? `/${loja.slug}` : `/loja/${pedido.empresa_id}`
  const qtdItens = itens.reduce((s, i) => s + (Number(i.quantidade) || 1), 0)
  const passos = STATUS_STEPS.map(s => (s.key === 'saiu' && retirada ? { ...s, label: 'Pronto para retirada' } : s))
  const passoAtual = passos[Math.max(0, activeIdx)]
  const subtituloHero = isCancelado ? 'Este pedido foi cancelado.'
    : pedido.status === 'entregue' ? (retirada ? 'Pedido retirado. Bom apetite!' : 'Pedido entregue. Bom apetite!')
    : pedido.status === 'saiu_entrega' ? (retirada ? 'Seu pedido está pronto pra retirar.' : 'Seu pedido está a caminho.')
    : 'Recebemos seu pedido — acompanhe abaixo.'
  const subtituloStatus = activeIdx >= 4 ? 'Pedido concluído'
    : activeIdx === 3 ? (retirada ? 'Pronto no balcão' : 'A caminho de você')
    : 'Do pedido ao preparo'
  const numeroPedido = pedido.numero_pedido ?? shortId(pedido.id)
  const telLoja = (() => {
    const d = String(loja?.telefone_contato ?? '').replace(/\D/g, '')
    return d.length >= 10 ? (d.startsWith('55') ? d : `55${d}`) : null
  })()

  return (
    <div className="dpd-root" data-tema={tema}>
      <main className="dpd-main">
        {/* Herói: o que o cliente quer saber de relance */}
        <section className="dpd-card">
          <div className="dpd-hero-topo">
            <button type="button" className="dpd-hero-logo" onClick={() => navigate(caminhoLoja)} title="Voltar à loja">
              {loja?.logo_url
                ? <img src={loja.logo_url} alt={loja.nome} style={{ width: '100%', height: '100%', borderRadius: '50%', objectFit: 'cover' }} />
                : (loja?.nome ?? 'L').trim().charAt(0).toUpperCase()}
            </button>
            <div style={{ minWidth: 0 }}>
              {loja?.nome && <p className="dpd-hero-loja">{loja.nome}</p>}
              <h1 className="dpd-hero-num">Pedido <IconRecibo /> {numeroPedido}</h1>
              <p className="dpd-hero-sub">{subtituloHero}</p>
            </div>
          </div>

          <div className="dpd-info">
            <span className="dpd-info-rot">Modalidade</span>
            <span className="dpd-info-val">{retirada ? 'Retirada na loja' : 'Entrega no endereço'}</span>
          </div>

          <div className="dpd-info dpd-info--roxo">
            <span className="dpd-info-rot">Pagamento</span>
            <span className="dpd-info-val">{ehDividido(pedido) ? textoPagamento(pedido) : paymLabel(pedido.forma_pagamento)}</span>
            {Number(pedido.troco_para) > 0 && (
              <span className="dpd-info-extra">Troco para R$ {fmt(pedido.troco_para)}</span>
            )}
          </div>

          {!retirada && pedido.endereco_rua && (
            <div className="dpd-endereco">
              {pedido.endereco_rua}{pedido.endereco_numero ? ` ${pedido.endereco_numero}` : ''}
              {pedido.endereco_complemento && ` · ${pedido.endereco_complemento}`}
              {pedido.endereco_bairro && ` · ${pedido.endereco_bairro}`}
            </div>
          )}

          {!isCancelado && pedido.status !== 'entregue' && (pedido.agendado_para || pedido.pronto_previsto_at) && (
            <div className="dpd-previsao">
              <IconClock />
              <div>
                <span className="dpd-info-rot">
                  {pedido.agendado_para ? 'Agendado para' : retirada ? 'Pronto para retirar' : 'Previsão'}
                </span>
                <span className="dpd-info-val">{pedido.encomenda && pedido.agendado_para
                  ? new Date(pedido.agendado_para).toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: 'America/Fortaleza' })
                    + (pedido.encomenda_com_hora ? ` às ${new Date(pedido.agendado_para).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', timeZone: 'America/Fortaleza' })}` : '')
                  : diaHora(pedido.agendado_para || pedido.pronto_previsto_at)}</span>
              </div>
            </div>
          )}

          <div className="dpd-hero-rodape">
            <span className="dpd-qtd-pill"><IconCesta /> {qtdItens} {qtdItens === 1 ? 'item' : 'itens'}</span>
            <span className="dpd-hero-total">R$ {fmt(pedido.total)}</span>
          </div>
        </section>

        {/* Itens atrás de um botão: a tela abre no que importa agora */}
        <button type="button" className="dpd-ver-itens" onClick={() => setVerItens(v => !v)} aria-expanded={verItens}>
          <IconLista /> {verItens ? 'Esconder itens' : 'Ver itens do pedido'}
        </button>
        {verItens && (
          <section className="dpd-card">
            {itens.length > 0 && (
              <div className="dpd-itens">
                {itens.map((item, i) => (
                  <div key={item.produto_id ?? i} className="dpd-item">
                    <span className="dpd-item-qty">{item.quantidade}x</span>
                    <span className="dpd-item-nome">{item.nome}</span>
                    <span className="dpd-item-sub">R$ {fmt(item.subtotal)}</span>
                  </div>
                ))}
              </div>
            )}
            <div className="dpd-totais">
              <div className="dpd-total-linha">
                <span>Subtotal</span>
                <span>R$ {fmt(pedido.subtotal)}</span>
              </div>
              {!retirada && (
                <div className="dpd-total-linha">
                  <span>Taxa de entrega</span>
                  <span>{Number(pedido.taxa_entrega) === 0 ? 'Grátis' : `R$ ${fmt(pedido.taxa_entrega)}`}</span>
                </div>
              )}
              {Number(pedido.acrescimo) > 0 && (
                <div className="dpd-total-linha">
                  <span>Taxa do cartão</span>
                  <span>R$ {fmt(pedido.acrescimo)}</span>
                </div>
              )}
              <div className="dpd-total-linha dpd-total-linha--total">
                <span>Total</span>
                <strong>R$ {fmt(pedido.total)}</strong>
              </div>
            </div>
          </section>
        )}

        {/* Status: régua horizontal com o passo atual em destaque */}
        {!isCancelado ? (
          <section className="dpd-card">
            <div className="dpd-status-topo">
              <span className="dpd-status-rot">STATUS</span>
              {pedido.status !== 'entregue' && (
                <button type="button" className="dpd-ao-vivo" onClick={fetchPedido} title="Atualizar agora">AO VIVO</button>
              )}
            </div>
            <p className="dpd-status-sub">{subtituloStatus}</p>
            <div className="dpd-regua" aria-label="Progresso do pedido">
              {passos.map((step, i) => {
                const feito = i < activeIdx || (i === activeIdx && pedido.status === 'entregue')
                const atual = i === activeIdx && !feito
                return (
                  <div key={step.key} style={{ display: 'contents' }}>
                    <span className={`dpd-regua-ponto${feito ? ' dpd-regua-ponto--feito' : ''}${atual ? ' dpd-regua-ponto--atual' : ''}`}
                      title={step.label}>
                      {feito && <IconCheck />}
                    </span>
                    {i < passos.length - 1 && (
                      <span className={`dpd-regua-linha${i < activeIdx ? ' dpd-regua-linha--feita' : ''}`} />
                    )}
                  </div>
                )
              })}
            </div>
            {passoAtual && (
              <div className="dpd-status-atual">
                <span className="dpd-status-icone"><passoAtual.icon /></span>
                <span className="dpd-status-nome">{passoAtual.label}</span>
              </div>
            )}
            {lastUpdate && pedido.status !== 'entregue' && (
              <p className="dpd-update-time">
                Atualizado às {lastUpdate.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })} · a tela atualiza sozinha
              </p>
            )}
          </section>
        ) : (
          <section className="dpd-card dpd-card--cancelado">
            <div className="dpd-cancelado-icon">
              <IconX />
            </div>
            <h2 className="dpd-cancelado-title">Pedido cancelado</h2>
            {pedido.motivo_cancelamento && (
              <p className="dpd-cancelado-motivo">{pedido.motivo_cancelamento}</p>
            )}
          </section>
        )}

        {/* Pedido agendado: a hora combinada é a primeira coisa que o cliente
            precisa ver aqui — senão ele acha que o pedido travou. */}
        {pedido.agendado_para && (
          <section className="dpd-card" style={{ borderLeft: '3px solid #0284c7' }}>
            <h2 className="dpd-card-title">{pedido.encomenda ? '🎂 Encomenda marcada' : '🗓️ Pedido agendado'}</h2>
            <p style={{ margin: 0, fontSize: 15, lineHeight: 1.5 }}>
              {pedido.encomenda ? (
                <>
                  Está tudo certo — sua encomenda está marcada para o dia{' '}
                  <strong>{new Date(pedido.agendado_para).toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: 'America/Fortaleza' })}</strong>
                  {pedido.encomenda_com_hora && <> às <strong>{new Date(pedido.agendado_para).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', timeZone: 'America/Fortaleza' })}</strong></>}.
                  {' '}O restante do pagamento é feito na retirada.
                </>
              ) : (
                <>
                  Está tudo certo — seu pedido fica guardado para{' '}
                  <strong>{rotuloAgendado(pedido.agendado_para, { comData: true })}</strong>.
                  {' '}A loja começa a preparar perto do horário.
                </>
              )}
            </p>
          </section>
        )}

        {/* Código de entrega — cliente informa ao entregador na chegada */}
        {!isCancelado && pedido.status === 'saiu_entrega' && pedido.codigo_entrega && (
          <section className="dpd-card" style={{ textAlign: 'center', border: '2px solid #7c3aed', background: 'rgba(124,58,237,.08)' }}>
            <h2 className="dpd-card-title" style={{ marginBottom: 6 }}>🛵 Seu pedido saiu para entrega</h2>
            <p style={{ fontSize: 13.5, color: '#94a3b8', margin: '0 0 10px' }}>
              Informe este código ao entregador para confirmar o recebimento:
            </p>
            <div style={{
              fontSize: 40, fontWeight: 800, letterSpacing: 10, color: '#7c3aed',
              fontVariantNumeric: 'tabular-nums', paddingLeft: 10,
            }}>
              {pedido.codigo_entrega}
            </div>
          </section>
        )}

        {/* Pedido entregue — confirmação + avaliação */}
        {pedido.status === 'entregue' && (
          <section className="dpd-card" style={{ border: '2px solid #16a34a', background: 'rgba(34,197,94,.07)' }}>
            <h2 className="dpd-card-title" style={{ textAlign: 'center', marginBottom: 4 }}>🎉 Pedido entregue!</h2>

            {pedido.avaliacao_nota ? (
              <div style={{ textAlign: 'center' }}>
                <p style={{ fontSize: 14, color: '#16a34a', fontWeight: 700, margin: '6px 0' }}>Obrigado pela sua avaliação!</p>
                <div style={{ fontSize: 30, letterSpacing: 4 }}>
                  {[1, 2, 3, 4, 5].map(i => (
                    <span key={i} style={{ color: i <= pedido.avaliacao_nota ? '#f59e0b' : '#cbd5e1' }}>★</span>
                  ))}
                </div>
                {pedido.avaliacao_comentario && (
                  <p style={{ fontSize: 13.5, color: '#475569', fontStyle: 'italic', marginTop: 8 }}>
                    “{pedido.avaliacao_comentario}”
                  </p>
                )}
              </div>
            ) : (
              <div style={{ textAlign: 'center' }}>
                <p style={{ fontSize: 13.5, color: '#64748b', margin: '4px 0 8px' }}>Que tal avaliar seu pedido?</p>
                <div style={{ fontSize: 38, lineHeight: 1 }}>
                  {[1, 2, 3, 4, 5].map(i => (
                    <button
                      key={i}
                      type="button"
                      onClick={() => { setNota(i); setErroAval(null) }}
                      onMouseEnter={() => setHoverNota(i)}
                      onMouseLeave={() => setHoverNota(0)}
                      aria-label={`${i} estrela${i > 1 ? 's' : ''}`}
                      style={{
                        background: 'none', border: 'none', cursor: 'pointer', padding: '0 2px',
                        fontSize: 38, lineHeight: 1,
                        color: i <= (hoverNota || nota) ? '#f59e0b' : '#cbd5e1',
                      }}
                    >★</button>
                  ))}
                </div>
                <textarea
                  value={comentario}
                  onChange={e => setComentario(e.target.value)}
                  placeholder="Deixe um comentário (opcional)"
                  rows={3}
                  style={{
                    width: '100%', marginTop: 12, padding: '10px 12px', borderRadius: 10,
                    border: '1px solid #e2e8f0', background: '#fff', color: '#0f172a',
                    fontSize: 13.5, fontFamily: 'inherit', resize: 'vertical', boxSizing: 'border-box',
                  }}
                />
                {erroAval && <p style={{ fontSize: 12.5, color: '#dc2626', margin: '6px 0 0' }}>{erroAval}</p>}
                <button
                  type="button"
                  onClick={enviarAvaliacao}
                  disabled={enviandoAval}
                  style={{
                    width: '100%', marginTop: 10, padding: '12px 0', borderRadius: 10, border: 'none',
                    background: '#16a34a', color: '#fff', fontWeight: 800, fontSize: 15,
                    cursor: enviandoAval ? 'default' : 'pointer',
                  }}
                >
                  {enviandoAval ? 'Enviando...' : 'Enviar avaliação'}
                </button>
              </div>
            )}
          </section>
        )}

        {/* Cashback e indicação (mig 0177) — logo abaixo do "entregue", que é
            onde ele já está olhando. Aparece só se a loja ligou o programa. */}
        {pedido.status === 'entregue' && cashback?.ativo && cashback?.token && (
          <section className="dpd-card" style={{
            border: '2px solid #7c3aed',
            background: 'linear-gradient(135deg, rgba(124,58,237,.14), rgba(124,58,237,.05))',
            textAlign: 'center',
          }}>
            {Number(cashback.ganhou) > 0 ? (
              <>
                <div style={{ fontSize: 34, lineHeight: 1 }}>🎁</div>
                <h2 className="dpd-card-title" style={{ margin: '8px 0 4px' }}>
                  Parabéns! Você ganhou R$ {fmt(cashback.ganhou)} de cashback
                </h2>
                <p style={{ fontSize: 14, color: '#94a3b8', margin: '0 0 4px' }}>
                  Seu saldo na loja é de <b style={{ color: '#a78bfa' }}>R$ {fmt(cashback.saldo)}</b>.
                  É só avisar na hora de pagar que a loja desconta.
                </p>
                <p style={{ fontSize: 13.5, color: '#94a3b8', margin: '0 0 14px' }}>
                  Quer ganhar mais? Indique um amigo — quando ele fizer a primeira compra,
                  vocês dois ganham.
                </p>
              </>
            ) : (
              <>
                <div style={{ fontSize: 34, lineHeight: 1 }}>🎟️</div>
                <h2 className="dpd-card-title" style={{ margin: '8px 0 4px' }}>
                  Indique um amigo e ganhe {Number(cashback.pct_indicacao).toLocaleString('pt-BR')}%
                </h2>
                <p style={{ fontSize: 13.5, color: '#94a3b8', margin: '0 0 14px' }}>
                  Quando ele fizer a primeira compra, vocês dois ganham crédito pra
                  gastar aqui na loja.
                </p>
              </>
            )}

            <a
              href={`/c/${cashback.token}`}
              style={{
                display: 'block', padding: '14px 18px', borderRadius: 12,
                background: '#7c3aed', color: '#fff', fontWeight: 800, fontSize: 15,
                textDecoration: 'none',
              }}
            >
              {Number(cashback.ganhou) > 0 ? 'Ver meu saldo e indicar' : 'Pegar meu link'}
            </a>
          </section>
        )}

        {/* Pedido concluído ou cancelado: refazer com um toque (o Pix vencido tem o botão dele, logo abaixo) */}
        {(pedido.status === 'entregue' || (isCancelado && !(temPixOnline(pedido) && pedido.pix_status === 'pendente'))) && (
          <section className="dpd-card">
            <p style={{ margin: '0 0 10px', fontSize: 14, textAlign: 'center', opacity: .85 }}>
              {pedido.status === 'entregue' ? 'Gostou? Peça a mesma coisa de novo, já fica tudo na sacola.' : 'Quer tentar de novo? A sacola volta pronta.'}
            </p>
            <PedirDeNovo pedido={pedido} voltarPara={caminhoLoja} />
          </section>
        )}

        {/* PIX que venceu sem pagamento: o pedido já está cancelado */}
        {isCancelado && temPixOnline(pedido) && pedido.pix_status === 'pendente' && (
          <section className="dpd-card dpd-card--pix">
            <PixVencido pedido={pedido} voltarPara={caminhoLoja} />
          </section>
        )}

        {/* Pix pendente */}
        {temPixOnline(pedido) && pedido.pix_status === 'pendente' && !isCancelado && (
          <section className="dpd-card dpd-card--pix">
            {pedido.pix_qrcode ? (
              <>
                <h2 className="dpd-card-title">
                  {ehDividido(pedido)
                    ? `Pague R$ ${fmt(partesPagamento(pedido).find(x => x.forma === 'pix')?.valor)} com Pix`
                    : 'Pague com Pix'}
                </h2>
                {ehDividido(pedido) && (
                  <p className="dpd-pix-aviso" style={{ marginTop: 0 }}>
                    O resto você paga {retirada ? 'na retirada' : 'na entrega'}:{' '}
                    {partesPagamento(pedido).filter(x => x.forma !== 'pix')
                      .map(x => `R$ ${fmt(x.valor)} no ${nomeForma(x.forma)}`).join(' + ')}.
                  </p>
                )}
                <PrazoPix pedido={pedido} voltarPara={caminhoLoja}>
                <div className="dpd-pix-qr-wrap">
                  <img
                    src={`data:image/png;base64,${pedido.pix_qrcode}`}
                    alt="QR Code Pix"
                    className="dpd-pix-qr-img"
                  />
                </div>
                {pedido.pix_copia_cola && (
                  <div className="dpd-pix-copia-wrap">
                    <p className="dpd-pix-copia-label">Pix copia e cola</p>
                    <div className="dpd-pix-copia-row">
                      <span className="dpd-pix-copia-code">{pedido.pix_copia_cola}</span>
                      <button
                        className={`dpd-pix-copy-btn${pixCopied ? ' dpd-pix-copy-btn--done' : ''}`}
                        onClick={handleCopiarPix}
                        aria-label="Copiar código Pix"
                      >
                        {pixCopied ? 'Copiado!' : 'Copiar'}
                      </button>
                    </div>
                  </div>
                )}
                <p className="dpd-pix-aviso">Após o pagamento, o pedido será confirmado automaticamente.</p>
                </PrazoPix>
              </>
            ) : (
              <div className="dpd-pix-qr-placeholder">
                <IconStore />
                <p className="dpd-pix-msg">QR Code Pix em breve</p>
                <p className="dpd-pix-sub">O código de pagamento Pix será gerado em instantes.</p>
              </div>
            )}
          </section>
        )}

        {/* PIX na entrega — sem gateway: o cliente transfere direto pra chave da
            loja e manda o comprovante no WhatsApp.

            Esta era a parte mais apagada da tela: três linhas de 12px embaixo do
            status, sem valor e sem dizer o que fazer depois de pagar. Quem abre
            aqui já pediu — falta pagar, e é isso que a tela tem que gritar: o
            valor, a chave grande com um botão de copiar de verdade, o caminho
            pro WhatsApp e os três passos em ordem. */}
        {partesPagamento(pedido).some(x => x.forma === 'pix_entrega') && !isCancelado && (
          <section className="dpd-card dpd-pixe">
            <div className="dpd-pixe-topo">
              <span className="dpd-pixe-selo">PIX</span>
              <div>
                <h2 className="dpd-pixe-titulo">Falta pagar</h2>
                <p className="dpd-pixe-sub">Pague na chave da loja e mande o comprovante — é assim que seu pedido é liberado.</p>
              </div>
            </div>

            <div className="dpd-pixe-valor">
              <span>{ehDividido(pedido) ? 'Valor no PIX' : 'Valor do pedido'}</span>
              <strong>R$ {fmt(partesPagamento(pedido).find(x => x.forma === 'pix_entrega')?.valor ?? pedido.total)}</strong>
            </div>

            {loja?.chave_pix ? (
              <>
                <p className="dpd-pixe-rot">
                  Chave PIX da loja{loja.pix_nome ? ` — ${loja.pix_nome}` : ''}
                </p>
                <div className="dpd-pixe-chave">{loja.chave_pix}</div>
                <button
                  className={`dpd-pixe-btn dpd-pixe-btn--copiar${pixCopied ? ' dpd-pixe-btn--ok' : ''}`}
                  onClick={() => copiar(loja.chave_pix)}
                  aria-label="Copiar chave Pix"
                >
                  {pixCopied ? '✓ Chave copiada' : 'Copiar chave PIX'}
                </button>
              </>
            ) : (
              <p className="dpd-pixe-semchave">
                A loja ainda não cadastrou a chave PIX aqui. Chame no WhatsApp que eles te passam.
              </p>
            )}

            {/* O botão que fecha o ciclo. Sem ele o cliente paga e não sabe pra
                onde mandar o print — o pedido fica parado esperando um
                comprovante que ninguém pediu direito. */}
            {linkComprovante && (
              <a className="dpd-pixe-btn dpd-pixe-btn--wa" href={linkComprovante} target="_blank" rel="noopener noreferrer">
                💬 Mandar comprovante no WhatsApp
              </a>
            )}

            <ol className="dpd-pixe-passos">
              <li>Copie a chave e pague no app do seu banco</li>
              <li>Mande o comprovante pra loja no WhatsApp</li>
              <li>A loja confirma e começa a preparar</li>
            </ol>
          </section>
        )}

        {/* Esqueceu alguma coisa? (mig 0250)
            É aqui que o cliente cai depois de fechar, e é aqui que ele lembra.
            Sem isto o caminho é o WhatsApp da loja — que numa loja movimentada
            some no meio de 280 conversas. */}
        <AlterarMeuPedido pedido={pedido} loja={loja} />

        {/* O ponto no mapa, pro cliente conferir e consertar antes do motoboy sair */}
        {(pedido.tipo_entrega || 'entrega') === 'entrega' && (
          <MapaEntrega key={pedido.id} pedido={pedido} loja={loja} />
        )}

        {pedido.observacoes && (
          <section className="dpd-card">
            <h2 className="dpd-card-title">Observações</h2>
            <p className="dpd-obs">{pedido.observacoes}</p>
          </section>
        )}

        {/* Conversa com a loja */}
        {pedido.empresa_id && pedido.cliente_telefone && (
          <ChatLojaOnline
            empresaId={pedido.empresa_id}
            telefone={pedido.cliente_telefone}
            nome={pedido.cliente_nome}
          />
        )}

        {telLoja && (
          <div className="dpd-contato">
            <a className="dpd-contato-btn" target="_blank" rel="noopener noreferrer"
              href={`https://wa.me/${telLoja}?text=${encodeURIComponent(`Olá! Sobre o meu pedido #${numeroPedido}...`)}`}>
              <IconZap /> WhatsApp
            </a>
          </div>
        )}

        <p className="dpd-footer-note">
          Guarde este link para acompanhar seu pedido. Esta página atualiza automaticamente.
        </p>
      </main>

      <div className="dpd-voltar-wrap">
        <button type="button" className="dpd-voltar" onClick={() => navigate(caminhoLoja)}>
          Voltar ao cardápio
        </button>
      </div>

      {/* Quem cai direto aqui (link do PIX, histórico) não passou pela vitrine */}
      <AvisoCookies loja={loja} />
    </div>
  )
}
