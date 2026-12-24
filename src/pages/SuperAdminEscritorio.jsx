// Super Admin → Escritório FWC.
//
// A FWC desenhada como uma empresa grande: cada setor é uma sala, cada
// funcionário de IA é um bonequinho na mesa dele. Clicando no bonequinho o
// Wilde vê o que ele faz, lê as entregas, aprova, manda refazer, conversa e
// cobra. A Helena é a CEO: todo dia às 7h ela distribui as obrigações e cobra
// as pendências (edge function escritorio-ia).
//
// Regra que a tela inteira respeita: nada vai pro ar sozinho. Toda entrega fica
// "esperando sua aprovação" até o Wilde aprovar.

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { supabase, fetchAll, invocarEdge } from '../lib/supabaseClient'
import '../components/Page.css'
import './SuperAdminEscritorio.css'

const SALAS = [
  { id: 'diretoria',  nome: 'Diretoria',                    icone: '👑', cor: '#ede9fe', explica: 'Dá a direção e comanda o time no dia a dia.', larga: true, planta: '🪴' },
  { id: 'marketing',  nome: 'Marketing',                    icone: '📣', cor: '#fce7f3', explica: 'Faz a FWC ser conhecida e confiável na internet.', larga: true, planta: '🌿' },
  { id: 'comercial',  nome: 'Comercial',                    icone: '🤝', cor: '#cffafe', explica: 'Transforma quem se interessou em cliente.', planta: '🌵' },
  { id: 'sucesso',    nome: 'Sucesso do Cliente e Suporte', icone: '💜', cor: '#ffe4e6', explica: 'Faz o cliente usar bem, ficar e indicar.', planta: '🪴' },
  { id: 'financeiro', nome: 'Financeiro',                   icone: '💰', cor: '#dcfce7', explica: 'Cuida do dinheiro que entra e sai.', planta: '🌱' },
  { id: 'juridico',   nome: 'Jurídico',                     icone: '⚖️', cor: '#e0e7ff', explica: 'Protege a empresa: contratos, termos e LGPD.', planta: '📚' },
  { id: 'tecnologia', nome: 'Tecnologia',                   icone: '💻', cor: '#e5e7eb', explica: 'Constrói o sistema. Trabalham comigo no Claude Code.', larga: true, planta: '🖥️' },
]

const STATUS = {
  fila:        'Na fila',
  trabalhando: 'Fazendo agora',
  aprovacao:   'Esperando sua aprovação',
  aprovado:    'Aprovado',
  erro:        'Deu erro',
  arquivado:   'Arquivado',
}
const ORIGEM = { voce: 'você pediu', rotina: 'rotina fixa', helena: 'a CEO pediu', conversa: 'pedido na conversa' }
const DIAS = ['D', 'S', 'T', 'Q', 'Q', 'S', 'S']

const usd = (v) => 'US$ ' + Number(v || 0).toFixed(2)
const quando = (ts) => ts ? new Date(ts).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : ''

// ------------------------------------------------------------------ boneco
function Cabelo({ estilo, cor, atras }) {
  if (atras) {
    if (estilo === 'longo') return <path d="M42 40 Q42 20 60 20 Q78 20 78 40 L81 70 Q70 63 60 63 Q50 63 39 70 Z" fill={cor} />
    if (estilo === 'cacheado-longo') return <g fill={cor}>{[[42,50],[78,50],[40,62],[80,62],[44,70],[76,70]].map(([x,y],i)=><circle key={i} cx={x} cy={y} r="7" />)}</g>
    if (estilo === 'chanel') return <path d="M42 42 Q42 22 60 22 Q78 22 78 42 L79 56 L41 56 Z" fill={cor} />
    if (estilo === 'coque') return <circle cx="60" cy="21" r="8" fill={cor} />
    if (estilo === 'rabo') return <ellipse cx="80" cy="44" rx="5" ry="11" fill={cor} transform="rotate(-18 80 44)" />
    return null
  }
  if (estilo === 'careca') return <path d="M45 44 Q44 38 46 36 M75 44 Q76 38 74 36" stroke={cor} strokeWidth="3" fill="none" strokeLinecap="round" />
  if (estilo === 'cacheado' || estilo === 'cacheado-longo')
    return <g fill={cor}>{[[46,34],[52,28],[60,26],[68,28],[74,34],[44,41],[76,41]].map(([x,y],i)=><circle key={i} cx={x} cy={y} r="6.5" />)}</g>
  return <path d="M44 41 Q43 23 60 23 Q77 23 76 41 Q72 31 60 31 Q49 31 44 41 Z" fill={cor} />
}

function Boneco({ a, estado = 'parado' }) {
  const ap = a?.aparencia || {}
  const pele = ap.pele || '#e0ac69', cabelo = ap.cabelo || '#1f1a17', camisa = ap.camisa || '#7c3aed', estilo = ap.estilo || 'curto'
  const trab = estado === 'trabalhando'
  return (
    <svg viewBox="0 0 120 120" className={trab ? 'esc-trab' : ''} aria-hidden="true">
      <ellipse cx="60" cy="114" rx="46" ry="5" fill="rgba(0,0,0,.08)" />
      <rect x="36" y="42" width="48" height="46" rx="12" fill="#374151" />
      <Cabelo estilo={estilo} cor={cabelo} atras />
      <rect x="38" y="63" width="44" height="34" rx="14" fill={camisa} />
      <path d="M54 63 L60 71 L66 63" fill="rgba(255,255,255,.35)" />
      <rect x="55" y="55" width="10" height="10" rx="3" fill={pele} />
      <circle cx="60" cy="42" r="16" fill={pele} />
      <Cabelo estilo={estilo} cor={cabelo} />
      <ellipse className="esc-olho" cx="54" cy="43" rx="1.9" ry="2.4" fill="#111827" />
      <ellipse className="esc-olho" cx="66" cy="43" rx="1.9" ry="2.4" fill="#111827" />
      <circle cx="50" cy="48" r="2.4" fill="#f87171" opacity=".25" />
      <circle cx="70" cy="48" r="2.4" fill="#f87171" opacity=".25" />
      <path d={trab ? 'M56 50 Q60 52 64 50' : 'M55 49 Q60 54 65 49'} stroke="#7f1d1d" strokeWidth="1.6" fill="none" strokeLinecap="round" />
      {ap.oculos && <g stroke="#111827" strokeWidth="1.4" fill="rgba(255,255,255,.25)"><circle cx="54" cy="43" r="4.6" /><circle cx="66" cy="43" r="4.6" /><path d="M58.6 43 L61.4 43" /></g>}
      {/* mesa */}
      <rect x="8" y="86" width="104" height="9" rx="3" fill="#b45309" />
      <rect x="12" y="95" width="96" height="17" rx="2" fill="#92400e" />
      <rect x="18" y="99" width="22" height="9" rx="2" fill="#78350f" opacity=".5" />
      {/* notebook (o Wilde vê a tampa) */}
      <rect x="43" y="71" width="34" height="16" rx="2.5" fill="#1f2937" />
      <rect className="esc-tela-luz" x="43" y="71" width="34" height="16" rx="2.5" fill="#7c3aed" opacity={trab ? 1 : 0.25} />
      <circle cx="60" cy="79" r="2.6" fill="#fff" opacity=".9" />
      {/* mãos */}
      <circle className="esc-mao-e" cx="40" cy="86" r="4.2" fill={pele} />
      <circle className="esc-mao-d" cx="80" cy="86" r="4.2" fill={pele} />
      {/* caneca */}
      <rect x="92" y="77" width="9" height="10" rx="2" fill="#f3f4f6" stroke="#d1d5db" />
      <path d="M101 80 Q105 82 101 85" stroke="#d1d5db" strokeWidth="1.5" fill="none" />
      {estado === 'parado' && <text className="esc-dorme" x="80" y="26" fontSize="10" fontWeight="700" fill="#6b7280">z</text>}
    </svg>
  )
}

// ------------------------------------------------------------------ markdown simples
function linhaRica(texto) {
  return String(texto).split(/(\*\*[^*]+\*\*)/g).map((p, i) =>
    p.startsWith('**') && p.endsWith('**') ? <strong key={i}>{p.slice(2, -2)}</strong> : p)
}
function Md({ texto }) {
  const blocos = []
  let lista = null
  const fechar = () => { if (lista) { blocos.push(lista); lista = null } }
  String(texto || '').split('\n').forEach((l, i) => {
    const t = l.trim()
    if (!t) { fechar(); return }
    let m
    if ((m = t.match(/^#{1,4}\s+(.*)/))) { fechar(); blocos.push(<h3 key={i}>{linhaRica(m[1])}</h3>); return }
    if (/^(-{3,}|\*{3,})$/.test(t)) { fechar(); blocos.push(<hr key={i} />); return }
    if ((m = t.match(/^[-*•]\s+(.*)/))) {
      if (!lista || lista.tipo !== 'ul') { fechar(); lista = { tipo: 'ul', itens: [], key: i } }
      lista.itens.push(m[1]); return
    }
    if ((m = t.match(/^\d+[.)]\s+(.*)/))) {
      if (!lista || lista.tipo !== 'ol') { fechar(); lista = { tipo: 'ol', itens: [], key: i } }
      lista.itens.push(m[1]); return
    }
    fechar(); blocos.push(<p key={i}>{linhaRica(t)}</p>)
  })
  fechar()
  return (
    <div className="esc-md">
      {blocos.map(b => b && b.tipo
        ? (b.tipo === 'ul'
          ? <ul key={b.key}>{b.itens.map((x, j) => <li key={j}>{linhaRica(x)}</li>)}</ul>
          : <ol key={b.key}>{b.itens.map((x, j) => <li key={j}>{linhaRica(x)}</li>)}</ol>)
        : b)}
    </div>
  )
}

// ------------------------------------------------------------------ ouvir (voz do próprio aparelho)
// Usa a leitura em voz alta do navegador/celular: não custa nada e funciona no
// iPhone e no Android. O texto vai em pedaços curtos porque o Safari corta
// falas longas no meio.
const CHAVE_VEL = 'escritorio_voz_vel'
const VELS = [1, 1.25, 1.5, 2]
function velSalva() { try { const n = parseFloat(localStorage.getItem(CHAVE_VEL)); return VELS.includes(n) ? n : 1 } catch { return 1 } }
const fmtVel = (n) => String(n).replace('.', ',') + 'x'
const voz = {
  atual: null, pausado: false, ouvintes: new Set(),
  partes: [], idx: 0, rodada: 0, vel: velSalva(),
  avisar() { voz.ouvintes.forEach(f => f()) },
  assinar(f) { voz.ouvintes.add(f); return () => voz.ouvintes.delete(f) },
  estado() { return (voz.atual ? voz.atual + (voz.pausado ? ':p' : '') : '') + '#' + voz.vel },
}
const temVoz = typeof window !== 'undefined' && 'speechSynthesis' in window

const MASC = ['Felipe', 'Daniel', 'Ricardo', 'Antonio', 'Antônio', 'Tiago', 'Thiago', 'Fabio', 'Fábio', 'Davi', 'Eduardo', 'Paulo', 'Donato', 'Humberto', 'Julio', 'Nicolau', 'Valerio']
const FEM = ['Luciana', 'Francisca', 'Thalita', 'Maria', 'Joana', 'Camila', 'Vitória', 'Fernanda', 'Brenda', 'Leila', 'Leticia', 'Letícia', 'Manuela', 'Yara', 'Giovanna', 'Elza']
function generoVoz(v) {
  if (MASC.some(n => v.name.includes(n)) || /male(?!.*female)|masculin/i.test(v.name)) return 'masculina'
  if (FEM.some(n => v.name.includes(n)) || /female|feminin/i.test(v.name)) return 'feminina'
  return ''
}
function vozesPt() {
  if (!temVoz) return []
  return window.speechSynthesis.getVoices().filter(v => /^pt(-|_)?BR/i.test(v.lang) || v.lang === 'pt')
}
const CHAVE_VOZ = 'escritorio_voz'
function melhorVoz() {
  const vs = vozesPt()
  const salva = localStorage.getItem(CHAVE_VOZ)
  if (salva) { const v = vs.find(x => x.name === salva); if (v) return v }
  const pref = ['Luciana', 'Francisca', 'Thalita', 'Maria', 'Google português', 'Felipe', 'Daniel']
  for (const n of pref) { const v = vs.find(x => x.name.includes(n)); if (v) return v }
  return vs.find(v => v.localService) || vs[0] || null
}

function SeletorVoz() {
  const [vozes, setVozes] = useState(vozesPt)
  const [escolhida, setEscolhida] = useState(() => melhorVoz()?.name || '')
  const [aberto, setAberto] = useState(false)
  const [vel, setVel] = useState(voz.vel)
  useEffect(() => {
    if (!temVoz) return
    const att = () => { setVozes(vozesPt()); setEscolhida(e => e || melhorVoz()?.name || '') }
    window.speechSynthesis.addEventListener?.('voiceschanged', att)
    const t = setTimeout(att, 500)
    return () => { window.speechSynthesis.removeEventListener?.('voiceschanged', att); clearTimeout(t) }
  }, [])
  if (!temVoz) return null
  function escolher(nome) {
    localStorage.setItem(CHAVE_VOZ, nome); setEscolhida(nome)
    falar('teste-voz', 'Olá, Wilde! É assim que eu vou ler os relatórios do escritório para você.')
  }
  const temMasc = vozes.some(v => generoVoz(v) === 'masculina')
  return (
    <div style={{ position: 'relative' }}>
      <button className="esc-btn" onClick={() => setAberto(a => !a)}>🔊 Voz da leitura</button>
      {aberto && (
        <div className="esc-voz-menu">
          <b>Velocidade</b>
          <div style={{ display: 'flex', gap: 6, margin: '6px 0 10px', flexWrap: 'wrap' }}>
            {VELS.map(n => (
              <button key={n} className={'esc-voz-item' + (n === vel ? ' on' : '')} style={{ flex: 1, justifyContent: 'center' }} onClick={() => { mudarVel(n); setVel(n) }}>{fmtVel(n)}</button>
            ))}
          </div>
          <b>Escolha a voz</b>
          <div className="esc-dica">Toque numa voz para ouvir o teste. Ela fica salva neste aparelho.</div>
          {vozes.length
            ? vozes.map(v => {
                const g = generoVoz(v)
                return (
                  <button key={v.name} className={'esc-voz-item' + (v.name === escolhida ? ' on' : '')} onClick={() => escolher(v.name)}>
                    <span>{g === 'masculina' ? '👨' : g === 'feminina' ? '👩' : '🗣️'}</span>
                    <span style={{ flex: 1, textAlign: 'left' }}>{v.name.replace(/Microsoft |Google | - Portuguese \(Brazil\)|\(.*?\)/g, '').trim() || v.name}{g ? <small> · {g}</small> : null}</span>
                    {v.name === escolhida && <span>✓</span>}
                  </button>
                )
              })
            : <div className="esc-dica">Este aparelho não tem voz em português instalada.</div>}
          {!temMasc && <div className="esc-dica" style={{ marginTop: 8 }}>Não achei voz masculina aqui. No iPhone dá para baixar de graça em <b>Ajustes → Acessibilidade → Conteúdo Falado → Vozes → Português (Brasil)</b> (ex.: Felipe). Depois feche e abra esta tela.</div>}
        </div>
      )}
    </div>
  )
}

if (temVoz) { window.speechSynthesis.getVoices(); window.speechSynthesis.onvoiceschanged = () => window.speechSynthesis.getVoices() }

function textoFalado(md) {
  return String(md || '')
    .replace(/\*\*/g, '').replace(/^#{1,4}\s+/gm, '').replace(/^[-*•]\s+/gm, '')
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, '')
    .replace(/R\$\s?/g, 'R$ ').replace(/\n{2,}/g, '\n')
}
function pedacos(texto) {
  const saida = []
  for (const linha of texto.split('\n').map(l => l.trim()).filter(Boolean)) {
    const frases = linha.match(/[^.!?;:]+[.!?;:]*/g) || [linha]
    let atual = ''
    for (const f of frases) {
      if ((atual + f).length > 200 && atual) { saida.push(atual.trim()); atual = '' }
      atual += f
    }
    if (atual.trim()) saida.push(atual.trim())
  }
  return saida
}
function falarPartes(id, partes, inicio = 0) {
  const s = window.speechSynthesis
  s.cancel()
  if (!partes.length) return
  const v = melhorVoz()
  const rodada = ++voz.rodada
  voz.atual = id; voz.pausado = false; voz.partes = partes; voz.idx = inicio; voz.avisar()
  const fim = () => { if (voz.rodada === rodada) { voz.atual = null; voz.pausado = false; voz.avisar() } }
  partes.slice(inicio).forEach((p, k) => {
    const i = inicio + k
    const u = new SpeechSynthesisUtterance(p)
    u.lang = 'pt-BR'; if (v) u.voice = v; u.rate = 1.05 * voz.vel
    u.onstart = () => { if (voz.rodada === rodada) voz.idx = i }
    if (i === partes.length - 1) { u.onend = fim; u.onerror = fim }
    s.speak(u)
  })
}
function falar(id, md) { falarPartes(id, pedacos(textoFalado(md))) }
// Troca a velocidade; se estiver lendo, recomeça do trecho atual já na nova velocidade.
function mudarVel(n) {
  voz.vel = n
  try { localStorage.setItem(CHAVE_VEL, String(n)) } catch { /* sem armazenamento */ }
  if (voz.atual) falarPartes(voz.atual, voz.partes, voz.idx)
  else voz.avisar()
}
function proximaVel() { mudarVel(VELS[(VELS.indexOf(voz.vel) + 1) % VELS.length]) }
function pararVoz() { voz.rodada++; window.speechSynthesis.cancel(); voz.atual = null; voz.pausado = false; voz.avisar() }
function pausarVoz() { window.speechSynthesis.pause(); voz.pausado = true; voz.avisar() }
function retomarVoz() { window.speechSynthesis.resume(); voz.pausado = false; voz.avisar() }

function BotaoOuvir({ id, texto, mini = true }) {
  useSyncExternalStore(voz.assinar, voz.estado)
  if (!temVoz || !texto) return null
  const este = voz.atual === id
  const cls = 'esc-btn' + (mini ? ' mini' : '')
  if (!este) return <button className={cls} onClick={(e) => { e.stopPropagation(); falar(id, texto) }}>🔊 Ouvir</button>
  return <>
    <button className={cls} title="Velocidade da leitura" onClick={(e) => { e.stopPropagation(); proximaVel() }}>⏩ {fmtVel(voz.vel)}</button>
    {voz.pausado
      ? <button className={cls} onClick={(e) => { e.stopPropagation(); retomarVoz() }}>▶ Continuar</button>
      : <button className={cls} onClick={(e) => { e.stopPropagation(); pausarVoz() }}>⏸ Pausar</button>}
    <button className={cls} onClick={(e) => { e.stopPropagation(); pararVoz() }}>⏹ Parar</button>
  </>
}

// ------------------------------------------------------------------ uma entrega
function Entrega({ t, nomeAgente, aberta, alternar, onMudou, setErro }) {
  const [refazendo, setRefazendo] = useState(false)
  const [feedback, setFeedback] = useState('')
  const [ocupado, setOcupado] = useState(false)
  const [copiado, setCopiado] = useState(false)

  async function atualizar(campos, executar = false) {
    setOcupado(true)
    const { error } = await supabase.from('escritorio_tarefas').update({ ...campos, updated_at: new Date().toISOString() }).eq('id', t.id)
    if (error) { setErro(error.message); setOcupado(false); return }
    if (executar) {
      const r = await invocarEdge('escritorio-ia', { acao: 'executar', tarefa_id: t.id })
      if (r.error || r.data?.erro) setErro(r.data?.erro || 'Não consegui mandar trabalhar agora; a fila automática pega em até 10 minutos.')
    }
    setOcupado(false); setRefazendo(false); setFeedback('')
    onMudou()
  }

  async function copiar() {
    try { await navigator.clipboard.writeText(t.resultado || ''); setCopiado(true); setTimeout(() => setCopiado(false), 1800) } catch { setErro('Não consegui copiar.') }
  }

  return (
    <div className="esc-entrega">
      <div className="esc-entrega-cab" onClick={alternar}>
        <div className="tit">
          {t.titulo}
          <span className="sub">{nomeAgente ? `${nomeAgente} · ` : ''}{ORIGEM[t.origem] ?? t.origem} · {quando(t.entregue_em || t.created_at)}</span>
        </div>
        <span className={'esc-status ' + t.status}>{STATUS[t.status] ?? t.status}</span>
      </div>
      {aberta && (
        <div className="esc-entrega-corpo">
          <div className="esc-pedido"><b>O pedido:</b> {t.pedido}{t.feedback ? `\n\nSeu ajuste: ${t.feedback}` : ''}</div>
          {t.erro && <div className="esc-erro">{t.erro}</div>}
          {t.status === 'trabalhando' && <div className="esc-vazio">✍️ Trabalhando nisso agora… a entrega aparece aqui sozinha.</div>}
          {t.status === 'fila' && <div className="esc-vazio">⏳ Na fila. Começa em até 10 minutos, ou clique em "Começar agora".</div>}
          {t.resultado && t.status !== 'trabalhando' && <Md texto={t.resultado} />}

          {refazendo && (
            <div className="esc-form">
              <label>O que precisa mudar?</label>
              <textarea value={feedback} onChange={e => setFeedback(e.target.value)} placeholder="Ex.: deixa o gancho mais forte, fala de mesa em vez de delivery, texto mais curto…" />
            </div>
          )}

          <div className="esc-entrega-botoes">
            {t.status === 'aprovacao' && !refazendo && <>
              <button className="esc-btn verde mini" disabled={ocupado} onClick={() => atualizar({ status: 'aprovado' })}>✓ Aprovar</button>
              <button className="esc-btn mini" disabled={ocupado} onClick={() => setRefazendo(true)}>↻ Pedir para refazer</button>
            </>}
            {refazendo && <>
              <button className="esc-btn primario mini" disabled={ocupado || !feedback.trim()} onClick={() => atualizar({ status: 'fila', feedback: feedback.trim(), erro: null }, true)}>Mandar refazer</button>
              <button className="esc-btn mini" onClick={() => setRefazendo(false)}>Cancelar</button>
            </>}
            {t.status === 'fila' && <button className="esc-btn primario mini" disabled={ocupado} onClick={async () => {
              setOcupado(true)
              const r = await invocarEdge('escritorio-ia', { acao: 'executar', tarefa_id: t.id })
              if (r.error || r.data?.erro) setErro(r.data?.erro || 'Não consegui agora.')
              setOcupado(false); onMudou()
            }}>▶ Começar agora</button>}
            {t.status === 'erro' && <button className="esc-btn primario mini" disabled={ocupado} onClick={() => atualizar({ status: 'fila', erro: null, tentativas: 0 }, true)}>Tentar de novo</button>}
            {t.resultado && t.status !== 'trabalhando' && <BotaoOuvir id={'t' + t.id} texto={t.resultado} />}
            {t.resultado && <button className="esc-btn mini" onClick={copiar}>{copiado ? 'Copiado ✓' : 'Copiar texto'}</button>}
            {!['trabalhando', 'arquivado'].includes(t.status) && <button className="esc-btn mini" disabled={ocupado} onClick={() => atualizar({ status: 'arquivado' })}>Arquivar</button>}
          </div>
        </div>
      )}
    </div>
  )
}

// ------------------------------------------------------------------ painel do funcionário
function Painel({ a, tarefas, config, onFechar, onMudou, setErro, salvarMeta }) {
  const [aba, setAba] = useState(a.tipo === 'ia' ? 'entregas' : 'sobre')
  const [aberta, setAberta] = useState(null)
  const [msgs, setMsgs] = useState([])
  const [texto, setTexto] = useState('')
  const [enviando, setEnviando] = useState(false)
  const [novoTitulo, setNovoTitulo] = useState('')
  const [novoPedido, setNovoPedido] = useState('')
  const [meta, setMeta] = useState(config?.meta_do_mes || '')
  const fimChat = useRef(null)

  const minhas = useMemo(() => tarefas.filter(t => t.agente_id === a.id && t.status !== 'arquivado'), [tarefas, a.id])
  useEffect(() => () => { if (temVoz) pararVoz() }, [])

  useEffect(() => {
    if (aba !== 'conversar') return
    supabase.from('escritorio_mensagens').select('id, role, conteudo, created_at').eq('agente_id', a.id)
      .order('created_at', { ascending: false }).limit(60)
      .then(({ data }) => setMsgs((data ?? []).reverse()))
  }, [aba, a.id])
  useEffect(() => { fimChat.current?.scrollIntoView({ behavior: 'smooth' }) }, [msgs, enviando])

  async function enviar(m) {
    const mensagem = (m ?? texto).trim()
    if (!mensagem || enviando) return
    setTexto(''); setEnviando(true)
    setMsgs(v => [...v, { id: 'tmp' + Date.now(), role: 'user', conteudo: mensagem }])
    const r = await invocarEdge('escritorio-ia', { acao: 'conversar', agente_id: a.id, mensagem })
    setEnviando(false)
    if (r.error || r.data?.erro) { setErro(r.data?.erro || 'Não consegui falar com ele agora.'); return }
    setMsgs(v => [...v, { id: 'r' + Date.now(), role: 'assistant', conteudo: r.data.resposta }])
    if (r.data.tarefa_id) onMudou()
  }

  async function darTarefa() {
    if (!novoTitulo.trim() || !novoPedido.trim()) return
    setEnviando(true)
    const { data, error } = await supabase.from('escritorio_tarefas')
      .insert({ agente_id: a.id, titulo: novoTitulo.trim(), pedido: novoPedido.trim(), origem: 'voce' }).select('id').single()
    if (error) { setErro(error.message); setEnviando(false); return }
    await invocarEdge('escritorio-ia', { acao: 'executar', tarefa_id: data.id })
    setEnviando(false); setNovoTitulo(''); setNovoPedido('')
    setAba('entregas'); setAberta(data.id); onMudou()
  }

  const sugestoes = a.id === 'helena'
    ? ['Como está a empresa hoje?', 'Quem está atrasado?', 'O que eu preciso decidir esta semana?', 'Me explica como funciona uma empresa com setores']
    : ['Como está o seu trabalho?', 'Cadê a entrega de hoje?', 'Faz uma versão nova pra mim', 'O que você precisa de mim?']

  return (
    <div className="esc-fundo" onClick={onFechar}>
      <div className="esc-painel" onClick={e => e.stopPropagation()}>
        <div className="esc-painel-cab">
          <Boneco a={a} estado={minhas.some(t => t.status === 'trabalhando') ? 'trabalhando' : 'acordado'} />
          <div>
            <h2>{a.nome}</h2>
            <div className="cargo">{a.cargo}</div>
          </div>
          <button className="esc-fechar" onClick={onFechar} aria-label="Fechar">×</button>
        </div>

        <div className="esc-painel-abas">
          {a.tipo === 'ia' && <button className={aba === 'entregas' ? 'ativa' : ''} onClick={() => setAba('entregas')}>Entregas ({minhas.length})</button>}
          {a.tipo === 'ia' && <button className={aba === 'conversar' ? 'ativa' : ''} onClick={() => setAba('conversar')}>Conversar e cobrar</button>}
          {a.tipo === 'ia' && <button className={aba === 'tarefa' ? 'ativa' : ''} onClick={() => setAba('tarefa')}>Dar tarefa</button>}
          <button className={aba === 'sobre' ? 'ativa' : ''} onClick={() => setAba('sobre')}>{a.tipo === 'dono' ? 'Seu papel' : 'O que eu faço'}</button>
        </div>

        <div className="esc-painel-corpo">
          {aba === 'sobre' && <>
            <div className="esc-bloco"><h4>{a.tipo === 'dono' ? 'Seu papel' : 'O que eu faço'}</h4>{a.resumo}</div>
            <div className="esc-bloco"><h4>O que eu entrego</h4>{a.entregas}</div>
            <div className="esc-bloco">
              <h4>Minha rotina (obrigações fixas)</h4>{a.rotina_texto}
              {a.tipo === 'ia' && <div className="esc-dias">{DIAS.map((d, i) => <span key={i} className={(a.rotina_dias || []).includes(i) ? 'on' : ''}>{d}</span>)}</div>}
            </div>
            {a.tipo === 'dev' && <div className="esc-aviso">Os funcionários da Tecnologia trabalham comigo no Claude Code (no VS Code), mexendo no sistema. Para pedir algo a eles, fale comigo lá: "manda o {a.nome} fazer…".</div>}
            {a.tipo === 'dono' && <div className="esc-form">
              <label>Meta do mês (a CEO organiza o time em cima disso)</label>
              <textarea value={meta} onChange={e => setMeta(e.target.value)} />
              <div className="esc-dica">Escreva o que você quer alcançar este mês, com números se puder. Ex.: "5 lojas novas e postar todo dia".</div>
              <button className="esc-btn primario" style={{ marginTop: 10 }} onClick={() => salvarMeta(meta)}>Salvar meta</button>
            </div>}
          </>}

          {aba === 'entregas' && (minhas.length
            ? minhas.map(t => <Entrega key={t.id} t={t} aberta={aberta === t.id} alternar={() => setAberta(aberta === t.id ? null : t.id)} onMudou={onMudou} setErro={setErro} />)
            : <div className="esc-vazio">Ainda sem entregas. Dê uma tarefa ou espere a rotina (o próximo dia de trabalho dele).</div>)}

          {aba === 'conversar' && (
            <div className="esc-chat">
              <div className="esc-chat-lista">
                {!msgs.length && <div className="esc-vazio">Fale com {a.nome} como fala com um funcionário: pergunte, cobre ou peça um trabalho. Se você pedir algo, ele já começa a fazer.</div>}
                {msgs.map(m => <div key={m.id} className={'esc-msg ' + m.role}>{m.conteudo}{m.role === 'assistant' && <div className="esc-msg-ouvir"><BotaoOuvir id={'m' + m.id} texto={m.conteudo} /></div>}</div>)}
                {enviando && <div className="esc-msg assistant">digitando…</div>}
                <div ref={fimChat} />
              </div>
              {!msgs.length && <div className="esc-sugestoes">{sugestoes.map(s => <button key={s} onClick={() => enviar(s)}>{s}</button>)}</div>}
              <div className="esc-chat-form">
                <textarea value={texto} onChange={e => setTexto(e.target.value)} placeholder={`Escreva para ${a.nome}…`}
                  onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); enviar() } }} />
                <button className="esc-btn primario" disabled={enviando || !texto.trim()} onClick={() => enviar()}>Enviar</button>
              </div>
            </div>
          )}

          {aba === 'tarefa' && (
            <div className="esc-form">
              <div className="esc-bloco">Diga o que precisa como diria a um funcionário. {a.nome} começa na hora e a entrega aparece em "Entregas" para você aprovar.</div>
              <label>Título</label>
              <input value={novoTitulo} onChange={e => setNovoTitulo(e.target.value)} placeholder="Ex.: Roteiro sobre comanda de papel" />
              <label>O que você precisa</label>
              <textarea value={novoPedido} onChange={e => setNovoPedido(e.target.value)} placeholder="Explique com detalhes: para quem é, o que precisa ter, tamanho, prazo…" />
              <button className="esc-btn primario" style={{ marginTop: 12 }} disabled={enviando || !novoTitulo.trim() || !novoPedido.trim()} onClick={darTarefa}>
                {enviando ? 'Enviando…' : 'Mandar fazer'}
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

// ------------------------------------------------------------------ tela
export default function SuperAdminEscritorio() {
  const [agentes, setAgentes] = useState([])
  const [tarefas, setTarefas] = useState([])
  const [config, setConfig] = useState(null)
  const [gasto, setGasto] = useState(0)
  const [cerebro, setCerebro] = useState([])
  const [aba, setAba] = useState('escritorio')
  const [aberto, setAberto] = useState(null)
  const [erro, setErro] = useState(null)
  const [aviso, setAviso] = useState(null)
  const [loading, setLoading] = useState(true)
  const [editandoMeta, setEditandoMeta] = useState(false)
  const [meta, setMeta] = useState('')
  const [abertaCaixa, setAbertaCaixa] = useState(null)
  const [editCerebro, setEditCerebro] = useState(null)

  const carregar = useCallback(async () => {
    const desde = new Date(); desde.setDate(desde.getDate() - 45)
    const [ag, ts, cf, g, cb] = await Promise.all([
      supabase.from('escritorio_agentes').select('*').eq('ativo', true).order('ordem'),
      fetchAll(() => supabase.from('escritorio_tarefas')
        .select('id, agente_id, titulo, pedido, origem, status, resultado, feedback, erro, tentativas, custo_usd, entregue_em, created_at')
        .or(`created_at.gte.${desde.toISOString()},status.in.(fila,trabalhando,aprovacao,erro)`)
        .order('created_at', { ascending: false })),
      supabase.from('escritorio_config').select('*').eq('id', 1).single(),
      supabase.rpc('escritorio_gasto_mes'),
      supabase.from('escritorio_cerebro').select('*').order('ordem'),
    ])
    const e = ag.error || ts.error || cf.error
    if (e) setErro(e.message)
    setAgentes(ag.data ?? []); setTarefas(ts.data ?? []); setConfig(cf.data ?? null)
    setGasto(Number(g.data ?? 0)); setCerebro(cb.data ?? [])
    setLoading(false)
  }, [])

  useEffect(() => { carregar() }, [carregar])

  // Enquanto alguém trabalha, a tela se atualiza sozinha
  const alguemTrabalhando = tarefas.some(t => t.status === 'trabalhando' || t.status === 'fila')
  useEffect(() => {
    const id = setInterval(carregar, alguemTrabalhando ? 8000 : 60000)
    return () => clearInterval(id)
  }, [carregar, alguemTrabalhando])

  const porAgente = useMemo(() => {
    const m = {}
    for (const t of tarefas) {
      const x = m[t.agente_id] ??= { trabalhando: 0, aprovacao: 0, fila: 0, erro: 0 }
      if (x[t.status] !== undefined) x[t.status]++
    }
    return m
  }, [tarefas])

  const nomes = useMemo(() => Object.fromEntries(agentes.map(a => [a.id, a.nome])), [agentes])
  const caixa = tarefas.filter(t => t.status === 'aprovacao')
  const trabalhandoAgora = tarefas.filter(t => t.status === 'trabalhando').length
  const naFila = tarefas.filter(t => t.status === 'fila').length
  const limite = Number(config?.limite_mensal_usd ?? 40)
  const funcionariosIA = agentes.filter(a => a.tipo === 'ia').length

  async function salvarConfig(campos, msg) {
    const { error } = await supabase.from('escritorio_config').update({ ...campos, updated_at: new Date().toISOString() }).eq('id', 1)
    if (error) { setErro(error.message); return }
    if (msg) setAviso(msg)
    carregar()
  }

  async function reunirTime() {
    const r = await invocarEdge('escritorio-ia', { acao: 'planejar' })
    if (r.error || r.data?.erro) { setErro(r.data?.erro || 'Não consegui chamar a Helena agora.'); return }
    setAviso('A Helena está reunindo o time. Em 1 ou 2 minutos o plano dela aparece na caixa de aprovação, e quem recebeu tarefa começa a trabalhar.')
    setTimeout(carregar, 4000)
  }

  async function mudarLimite() {
    const v = window.prompt('Limite de gasto do Escritório por mês, em dólares (ex.: 40):', String(limite))
    if (v == null) return
    const n = Number(String(v).replace(',', '.'))
    if (!(n >= 0)) { setErro('Valor inválido.'); return }
    salvarConfig({ limite_mensal_usd: n }, `Limite do mês: ${usd(n)}.`)
  }

  async function salvarCerebro(item) {
    const { error } = item.id
      ? await supabase.from('escritorio_cerebro').update({ titulo: item.titulo, conteudo: item.conteudo, updated_at: new Date().toISOString() }).eq('id', item.id)
      : await supabase.from('escritorio_cerebro').insert({ chave: 'item-' + Date.now(), titulo: item.titulo, conteudo: item.conteudo, ordem: 100 })
    if (error) { setErro(error.message); return }
    setEditCerebro(null); setAviso('Cérebro atualizado. A partir de agora todo o time usa a informação nova.'); carregar()
  }

  function estadoDe(a) {
    const s = porAgente[a.id] || {}
    if (a.tipo === 'dev') return { estado: 'acordado', etiqueta: 'Claude Code', cls: 'dev' }
    if (a.tipo === 'dono') return { estado: 'acordado', etiqueta: caixa.length ? `${caixa.length} p/ aprovar` : 'tudo em dia', cls: caixa.length ? 'apr' : '' , balao: caixa.length ? 'Sua vez!' : null }
    if (s.trabalhando) return { estado: 'trabalhando', etiqueta: 'trabalhando…', cls: 'trab', balao: '✍️ digitando' }
    if (s.aprovacao) return { estado: 'acordado', etiqueta: `${s.aprovacao} entrega(s)`, cls: 'apr', balao: 'Tenho entrega pra você!', balaoCls: 'apr' }
    if (s.erro) return { estado: 'acordado', etiqueta: 'precisa de ajuda', cls: 'erro', balao: '😕 deu erro' }
    if (s.fila) return { estado: 'acordado', etiqueta: `${s.fila} na fila`, cls: '' }
    return { estado: 'parado', etiqueta: 'livre', cls: '' }
  }

  const agenteAberto = aberto ? agentes.find(a => a.id === aberto) : null

  return (
    <div className="page esc">
      <div className="esc-topo">
        <div>
          <h1>🏢 Escritório FWC</h1>
          <p>A FWC organizada como uma empresa grande: cada sala é um setor e cada bonequinho é um funcionário de IA. <b>Clique em qualquer um</b> para ver o que faz, ler as entregas, aprovar, conversar e cobrar. Nada vai pro ar sem a sua aprovação.</p>
        </div>
        <div className="esc-acoes">
          <button className="esc-btn primario" onClick={reunirTime}>👩‍💼 Helena, reúne o time agora</button>
          <SeletorVoz />
          <button className="esc-btn" onClick={() => salvarConfig({ rotina_ativa: !config?.rotina_ativa }, config?.rotina_ativa ? 'Rotina automática desligada: ninguém trabalha sozinho até você ligar de novo.' : 'Rotina automática ligada: todo dia às 7h a Helena organiza o time.')}>
            {config?.rotina_ativa ? '⏸ Pausar rotina automática' : '▶ Ligar rotina automática'}
          </button>
        </div>
      </div>

      {erro && <div className="esc-erro" onClick={() => setErro(null)} style={{ cursor: 'pointer' }}>{erro} (clique para fechar)</div>}
      {aviso && <div className="esc-aviso" onClick={() => setAviso(null)} style={{ cursor: 'pointer' }}>{aviso}</div>}

      <div className="esc-kpis">
        <div className={'esc-kpi clicavel' + (caixa.length ? ' alerta' : '')} onClick={() => setAba('caixa')}>
          <b>{caixa.length}</b><span>entregas esperando sua aprovação</span>
        </div>
        <div className="esc-kpi"><b>{trabalhandoAgora}</b><span>trabalhando agora{naFila ? ` · ${naFila} na fila` : ''}</span></div>
        <div className="esc-kpi"><b>{funcionariosIA}</b><span>funcionários de IA em {SALAS.length - 1} setores</span></div>
        <div className={'esc-kpi clicavel' + (gasto >= limite * 0.8 ? ' alerta' : '')} onClick={mudarLimite} title="Clique para mudar o limite">
          <b>{usd(gasto)}</b><span>gasto no mês · limite {usd(limite)} (clique para mudar)</span>
        </div>
        <div className="esc-kpi"><b>{config?.rotina_ativa ? 'Ligada' : 'Pausada'}</b><span>rotina automática (seg a sáb, 7h)</span></div>
      </div>

      <div className="esc-meta">
        <div style={{ fontSize: 28 }}>🎯</div>
        <div style={{ flex: 1 }}>
          <div className="rotulo">Meta do mês — a CEO organiza todo mundo em cima disso</div>
          {editandoMeta
            ? <>
                <textarea value={meta} onChange={e => setMeta(e.target.value)} />
                <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
                  <button className="esc-btn mini" onClick={() => { salvarConfig({ meta_do_mes: meta }, 'Meta salva. A Helena usa ela no próximo plano.'); setEditandoMeta(false) }}>Salvar</button>
                  <button className="esc-btn mini" onClick={() => setEditandoMeta(false)}>Cancelar</button>
                </div>
              </>
            : <div className="texto">{config?.meta_do_mes || 'Sem meta definida. Clique em "Mudar" e escreva o que você quer alcançar este mês.'}</div>}
        </div>
        {!editandoMeta && <button className="esc-btn mini" onClick={() => { setMeta(config?.meta_do_mes || ''); setEditandoMeta(true) }}>Mudar</button>}
      </div>

      <div className="esc-abas">
        <button className={'esc-aba' + (aba === 'escritorio' ? ' ativa' : '')} onClick={() => setAba('escritorio')}>🏢 Escritório</button>
        <button className={'esc-aba' + (aba === 'caixa' ? ' ativa' : '')} onClick={() => setAba('caixa')}>📥 Caixa de aprovação{caixa.length ? <span className="bolinha">{caixa.length}</span> : null}</button>
        <button className={'esc-aba' + (aba === 'cerebro' ? ' ativa' : '')} onClick={() => setAba('cerebro')}>🧠 Cérebro da empresa</button>
        <button className={'esc-aba' + (aba === 'como' ? ' ativa' : '')} onClick={() => setAba('como')}>❓ Como funciona</button>
      </div>

      {loading && <div className="esc-vazio">Abrindo o escritório…</div>}

      {!loading && aba === 'escritorio' && (
        <div className="esc-andar">
          {SALAS.map(s => {
            const time = agentes.filter(a => a.sala === s.id)
            if (!time.length) return null
            return (
              <div key={s.id} className={'esc-sala' + (s.larga ? ' larga' : '')} style={{ backgroundColor: s.cor }}>
                <span className="esc-planta">{s.planta}</span>
                <div className="esc-sala-cab">
                  <div className="icone">{s.icone}</div>
                  <div><h3>{s.nome}</h3><small>{s.explica}</small></div>
                </div>
                <div className="esc-mesas">
                  {time.map(a => {
                    const st = estadoDe(a)
                    return (
                      <button key={a.id} className="esc-mesa" onClick={() => setAberto(a.id)} title={`Abrir ${a.nome}`}>
                        {st.balao && <span className={'esc-balao ' + (st.balaoCls || '')}>{st.balao}</span>}
                        <Boneco a={a} estado={st.estado} />
                        <div className="nome">{a.nome}</div>
                        <div className="cargo">{a.cargo}</div>
                        <span className={'etiqueta ' + st.cls}>{st.etiqueta}</span>
                      </button>
                    )
                  })}
                </div>
              </div>
            )
          })}
        </div>
      )}

      {!loading && aba === 'caixa' && (
        <div>
          <div className="esc-bloco">Aqui chega tudo que o time entregou. Leia, aprove o que está bom ou peça para refazer dizendo o que mudar. Depois de aprovado, é só copiar e postar ou mandar.</div>
          {caixa.length
            ? caixa.map(t => <Entrega key={t.id} t={t} nomeAgente={nomes[t.agente_id]} aberta={abertaCaixa === t.id} alternar={() => setAbertaCaixa(abertaCaixa === t.id ? null : t.id)} onMudou={carregar} setErro={setErro} />)
            : <div className="esc-vazio">🎉 Nada esperando você. O time está trabalhando.</div>}
        </div>
      )}

      {!loading && aba === 'cerebro' && (
        <div>
          <div className="esc-bloco">O cérebro é o que <b>todos</b> os funcionários sabem sobre a FWC. Se algo mudar (preço, cliente novo, regra), atualize aqui e o time inteiro passa a usar a informação nova.</div>
          {cerebro.map(c => (
            <div key={c.id} className="esc-cerebro-item">
              {editCerebro?.id === c.id
                ? <>
                    <input className="esc-btn" style={{ width: '100%', textAlign: 'left', marginBottom: 8 }} value={editCerebro.titulo} onChange={e => setEditCerebro({ ...editCerebro, titulo: e.target.value })} />
                    <textarea value={editCerebro.conteudo} onChange={e => setEditCerebro({ ...editCerebro, conteudo: e.target.value })} />
                    <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
                      <button className="esc-btn primario mini" onClick={() => salvarCerebro(editCerebro)}>Salvar</button>
                      <button className="esc-btn mini" onClick={() => setEditCerebro(null)}>Cancelar</button>
                    </div>
                  </>
                : <>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <h4 style={{ flex: 1 }}>{c.titulo}</h4>
                      <button className="esc-btn mini" onClick={() => setEditCerebro({ ...c })}>Editar</button>
                    </div>
                    <div className="conteudo">{c.conteudo}</div>
                  </>}
            </div>
          ))}
          {editCerebro && !editCerebro.id
            ? <div className="esc-cerebro-item">
                <input className="esc-btn" style={{ width: '100%', textAlign: 'left', marginBottom: 8 }} placeholder="Título (ex.: Cliente novo: Pizzaria X)" value={editCerebro.titulo} onChange={e => setEditCerebro({ ...editCerebro, titulo: e.target.value })} />
                <textarea placeholder="O que o time precisa saber" value={editCerebro.conteudo} onChange={e => setEditCerebro({ ...editCerebro, conteudo: e.target.value })} />
                <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
                  <button className="esc-btn primario mini" disabled={!editCerebro.titulo.trim()} onClick={() => salvarCerebro(editCerebro)}>Adicionar</button>
                  <button className="esc-btn mini" onClick={() => setEditCerebro(null)}>Cancelar</button>
                </div>
              </div>
            : <button className="esc-btn" onClick={() => setEditCerebro({ titulo: '', conteudo: '' })}>+ Ensinar algo novo ao time</button>}
        </div>
      )}

      {!loading && aba === 'como' && (
        <div className="esc-passos">
          <div className="esc-passo"><div className="num">1</div><h4>Você dá a direção</h4>Escreva a <b>meta do mês</b> no quadro roxo. Numa empresa grande, o dono não faz tudo: ele diz aonde quer chegar.</div>
          <div className="esc-passo"><div className="num">2</div><h4>A CEO comanda</h4>Todo dia às 7h (seg a sáb) a <b>Helena</b> olha a meta e o andamento, distribui as obrigações extras, cobra quem atrasou e te manda um resumo com uma lição de gestão. No sábado, o balanço da semana.</div>
          <div className="esc-passo"><div className="num">3</div><h4>Cada setor faz a sua parte</h4>Cada funcionário tem uma <b>rotina fixa</b> (ex.: Bruno escreve roteiro segunda, quarta e sexta). Quando está trabalhando, o bonequinho digita no notebook.</div>
          <div className="esc-passo"><div className="num">4</div><h4>Você aprova</h4>As entregas chegam na <b>Caixa de aprovação</b>. Aprove, ou peça para refazer dizendo o que mudar. Nada é postado nem enviado sozinho.</div>
          <div className="esc-passo"><div className="num">5</div><h4>Você cobra</h4>Clique no bonequinho → <b>Conversar e cobrar</b>. Pergunte, cobre, peça versão nova. Se pedir um trabalho, ele já começa.</div>
          <div className="esc-passo"><div className="num">6</div><h4>O custo fica sob controle</h4>Cada trabalho custa centavos de dólar. Existe um <b>limite por mês</b> (no quadro do gasto): chegou nele, o time para até você aumentar.</div>
        </div>
      )}

      {agenteAberto && (
        <Painel a={agenteAberto} tarefas={tarefas} config={config} onFechar={() => setAberto(null)} onMudou={carregar} setErro={setErro}
          salvarMeta={(m) => salvarConfig({ meta_do_mes: m }, 'Meta salva. A Helena usa ela no próximo plano.')} />
      )}
    </div>
  )
}
