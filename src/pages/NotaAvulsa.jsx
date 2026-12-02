import { useEffect, useMemo, useState } from 'react'
import { supabase } from '../lib/supabaseClient'
import { useAuth } from '../hooks/useAuth'
import './RaioEntrega.css'

// EMITIR NOTA (nota avulsa, 03/12/2026 — Auto Mec)
//
// Pra quem só emite NFC-e e não vende pelo sistema: digita as peças no celular,
// escolhe a forma de pagamento, emite e manda a nota pro cliente no WhatsApp.
// Cada peça leva o próprio NCM e se tem substituição tributária (ICMS já pago
// antes) — é o que muda o imposto da nota. A peça digitada uma vez fica
// lembrada: na próxima, escolher pelo nome já preenche NCM, valor e ST.

const fmtBRL = (v) => Number(v || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })
const fmtDataHora = (iso) => new Date(iso).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })
const soDigitos = (s) => String(s ?? '').replace(/\D/g, '')
const numero = (s) => Number(String(s ?? '').replace(/\./g, '').replace(',', '.')) || 0
const novoId = () => (crypto?.randomUUID ? crypto.randomUUID() : 'xxxxxxxx-xxxx-4xxx-8xxx-xxxxxxxxxxxx'.replace(/x/g, () => Math.floor(Math.random() * 16).toString(16)))
const pecaVazia = () => ({ descricao: '', ncm: '', quantidade: '1', valor: '', st: false })

const FORMAS = [
  { v: 'pix', t: 'Pix' },
  { v: 'dinheiro', t: 'Dinheiro' },
  { v: 'debito', t: 'Cartão de débito' },
  { v: 'credito', t: 'Cartão de crédito' },
]

const STATUS = {
  autorizada: { txt: 'Autorizada', cor: 'var(--success)', bg: 'var(--success-bg)' },
  cancelada: { txt: 'Cancelada', cor: 'var(--text-muted)', bg: 'var(--bg)' },
  rejeitada: { txt: 'Rejeitada', cor: 'var(--danger)', bg: 'var(--danger-bg)' },
  processando: { txt: 'Processando', cor: 'var(--primary)', bg: 'var(--primary-bg)' },
}

const CHAVE_RASCUNHO = 'nota-avulsa-rascunho'
function lerRascunho() {
  try { const r = JSON.parse(localStorage.getItem(CHAVE_RASCUNHO) || 'null'); return r && Array.isArray(r.pecas) ? r : null } catch { return null }
}
function gravarRascunho(r) { try { localStorage.setItem(CHAVE_RASCUNHO, JSON.stringify(r)) } catch { /* sem armazenamento */ } }
function apagarRascunho() { try { localStorage.removeItem(CHAVE_RASCUNHO) } catch { /* idem */ } }

const campo = { width: '100%', padding: '12px', fontSize: 16, border: '1px solid var(--border)', borderRadius: 10, background: 'var(--surface)', color: 'var(--text)', boxSizing: 'border-box' }
const rotulo = { fontSize: 13, color: 'var(--text-muted)', marginBottom: 4, display: 'block' }

function textoWhatsApp(nota, loja) {
  return `Olá! Segue a sua nota fiscal${nota.numero ? ` nº ${nota.numero}` : ''}${loja ? ` da ${loja}` : ''}, no valor de ${fmtBRL(nota.valor_total)}:\n${nota.danfe_url}`
}
function linkWhatsApp(nota, loja, fone) {
  const f = soDigitos(fone)
  const num = f.length === 10 || f.length === 11 ? '55' + f : f
  return `https://wa.me/${num}?text=${encodeURIComponent(textoWhatsApp(nota, loja))}`
}

export default function NotaAvulsa() {
  const { profile, empresa } = useAuth()
  const inicial = useMemo(lerRascunho, [])
  const [pecas, setPecas] = useState(inicial?.pecas?.length ? inicial.pecas : [pecaVazia()])
  const [forma, setForma] = useState(inicial?.forma ?? '')
  const [cpf, setCpf] = useState(inicial?.cpf ?? '')
  const [idVenda, setIdVenda] = useState(inicial?.idVenda ?? novoId())
  const [enviando, setEnviando] = useState(false)
  const [erro, setErro] = useState('')
  const [emitida, setEmitida] = useState(null)
  const [fone, setFone] = useState('')
  const [notas, setNotas] = useState([])
  const [ocupado, setOcupado] = useState(null)

  useEffect(() => { gravarRascunho({ pecas, forma, cpf, idVenda }) }, [pecas, forma, cpf, idVenda])

  async function carregar() {
    if (!profile?.empresa_id) return
    const { data } = await supabase.from('nfce_notas')
      .select('id, status, ambiente, numero, serie, danfe_url, valor_total, motivo_rejeicao, itens_avulsos, forma_pagamento, created_at')
      .eq('empresa_id', profile.empresa_id).not('itens_avulsos', 'is', null)
      .order('created_at', { ascending: false }).limit(200)
    setNotas(data ?? [])
  }
  useEffect(() => { carregar() }, [profile?.empresa_id]) // eslint-disable-line react-hooks/exhaustive-deps

  // Peças já usadas: a mais recente de cada nome vale.
  const lembradas = useMemo(() => {
    const m = new Map()
    for (const n of notas) for (const it of n.itens_avulsos ?? []) {
      const k = String(it.descricao ?? '').trim().toLowerCase()
      if (k && !m.has(k)) m.set(k, it)
    }
    return m
  }, [notas])

  const total = pecas.reduce((s, p) => s + Math.round(numero(p.quantidade) * numero(p.valor) * 100) / 100, 0)

  function mudar(i, chave, valor) {
    setPecas(ps => ps.map((p, j) => {
      if (j !== i) return p
      const nova = { ...p, [chave]: valor }
      if (chave === 'descricao') {
        const ant = lembradas.get(valor.trim().toLowerCase())
        if (ant) Object.assign(nova, { ncm: ant.ncm ?? '', st: ant.st === true, valor: p.valor || String(ant.valor_unitario ?? '').replace('.', ',') })
      }
      return nova
    }))
  }

  function validar() {
    if (!pecas.length) return 'Coloque pelo menos uma peça'
    for (const [i, p] of pecas.entries()) {
      const n = `Peça ${i + 1}`
      if (p.descricao.trim().length < 2) return `${n}: escreva a descrição`
      if (soDigitos(p.ncm).length !== 8) return `${n}: o NCM tem que ter 8 números`
      if (!(numero(p.quantidade) > 0)) return `${n}: quantidade inválida`
      if (!(numero(p.valor) > 0)) return `${n}: coloque o valor`
    }
    if (!forma) return 'Escolha a forma de pagamento'
    const d = soDigitos(cpf)
    if (d && d.length !== 11 && d.length !== 14) return 'CPF deve ter 11 números (ou CNPJ 14). Se o cliente não quiser, deixe em branco.'
    return ''
  }

  async function emitir() {
    const v = validar()
    if (v) { setErro(v); return }
    if (!window.confirm(`Emitir a nota de ${fmtBRL(total)}?`)) return
    setEnviando(true); setErro('')
    try {
      const { data: { session } } = await supabase.auth.getSession()
      const base = import.meta.env.VITE_SUPABASE_URL ?? 'https://ycytrsqdvrviihkqfvno.supabase.co'
      const r = await fetch(`${base}/functions/v1/emitir-nfce`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session?.access_token}` },
        body: JSON.stringify({
          acao: 'emitir_avulsa', id_venda: idVenda, forma_pagamento: forma, cpf: soDigitos(cpf),
          itens: pecas.map(p => ({ descricao: p.descricao.trim(), ncm: soDigitos(p.ncm), quantidade: numero(p.quantidade), valor_unitario: numero(p.valor), st: p.st })),
        }),
      })
      const j = await r.json().catch(() => ({}))
      if (j?.ok && j?.nota) {
        setEmitida(j.nota)
        setPecas([pecaVazia()]); setForma(''); setCpf(''); setIdVenda(novoId()); setFone('')
        apagarRascunho()
      } else if (j?.nota?.status === 'processando' || j?.status === 'processando') {
        // A SEFAZ ainda não respondeu. Mantém o mesmo id: tentar de novo devolve esta mesma nota.
        setErro('A SEFAZ ainda está processando a nota. Espere um minuto e toque em Emitir de novo (não sai em dobro).')
      } else if (j?.nota?.status === 'rejeitada' || j?.status === 'rejeitada') {
        // Rejeitada: a mesma venda volta com outro id pra poder corrigir e tentar de novo.
        setErro(`A SEFAZ recusou a nota: ${j?.mensagem || j?.nota?.motivo_rejeicao || 'sem motivo informado'}`)
        setIdVenda(novoId())
      } else {
        setErro(j?.error || j?.mensagem || `Não consegui emitir (erro ${r.status}). Tente de novo.`)
      }
    } catch (e) {
      setErro('Sem conexão com o servidor. Confira a internet e tente de novo: a nota não sai em dobro.')
    } finally {
      setEnviando(false)
      carregar()
    }
  }

  async function cancelar(n) {
    const just = window.prompt('Motivo do cancelamento (mínimo 15 letras). Só dá pra cancelar até 30 minutos depois de emitir.')
    if (just == null) return
    if (just.trim().length < 15) { window.alert('Escreva um motivo com pelo menos 15 letras.'); return }
    setOcupado(n.id)
    try {
      const { data: { session } } = await supabase.auth.getSession()
      const base = import.meta.env.VITE_SUPABASE_URL ?? 'https://ycytrsqdvrviihkqfvno.supabase.co'
      const r = await fetch(`${base}/functions/v1/emitir-nfce`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session?.access_token}` },
        body: JSON.stringify({ acao: 'cancelar', nota_id: n.id, justificativa: just.trim() }),
      })
      const j = await r.json().catch(() => ({}))
      window.alert(j?.ok ? 'Nota cancelada.' : `Não cancelou: ${j?.error || 'erro'}`)
    } finally { setOcupado(null); carregar() }
  }

  const loja = empresa?.nome

  return (
    <div className="re-page" style={{ maxWidth: 640 }}>
      <datalist id="pecas-lembradas">
        {[...lembradas.values()].map(it => <option key={it.descricao} value={it.descricao} />)}
      </datalist>

      {emitida && (
        <div className="card" style={{ border: '2px solid var(--success)' }}>
          <h2 className="re-card-title" style={{ margin: '0 0 6px', color: 'var(--success)' }}>
            ✅ Nota {emitida.numero ? `nº ${emitida.numero} ` : ''}autorizada
          </h2>
          <p style={{ margin: '0 0 12px', fontSize: 15 }}>
            Valor: <b>{fmtBRL(emitida.valor_total)}</b>
            {emitida.ambiente !== 'producao' && <span style={{ marginLeft: 8, fontSize: 12, color: 'var(--text-muted)' }}>(nota de TESTE, sem valor fiscal)</span>}
          </p>
          {emitida.danfe_url && (
            <>
              <label style={rotulo}>WhatsApp do cliente (opcional)</label>
              <input style={campo} type="tel" inputMode="tel" placeholder="(84) 99999-9999" value={fone} onChange={e => setFone(e.target.value)} />
              <div style={{ display: 'flex', gap: 8, marginTop: 10, flexWrap: 'wrap' }}>
                <a className="btn btn-primary" style={{ flex: '1 1 200px', textAlign: 'center', padding: 14, fontSize: 16 }}
                  href={linkWhatsApp(emitida, loja, fone)} target="_blank" rel="noreferrer">📲 Enviar no WhatsApp</a>
                <a className="btn btn-secondary" style={{ flex: '1 1 120px', textAlign: 'center', padding: 14, fontSize: 16 }}
                  href={emitida.danfe_url} target="_blank" rel="noreferrer">Ver nota</a>
              </div>
            </>
          )}
          <button className="btn btn-secondary" style={{ width: '100%', marginTop: 10, padding: 12 }} onClick={() => setEmitida(null)}>Fazer outra nota</button>
        </div>
      )}

      {!emitida && (
        <div className="card">
          <h2 className="re-card-title" style={{ margin: '0 0 4px' }}>Emitir nota fiscal</h2>
          <p style={{ margin: '0 0 14px', fontSize: 13, color: 'var(--text-muted)' }}>
            Coloque as peças vendidas. A nota sai na hora e você manda pro cliente no WhatsApp.
          </p>

          {pecas.map((p, i) => (
            <div key={i} style={{ border: '1px solid var(--border)', borderRadius: 12, padding: 12, marginBottom: 12, background: 'var(--bg)' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
                <b>Peça {i + 1}</b>
                {pecas.length > 1 && (
                  <button className="btn btn-secondary btn-sm" style={{ color: 'var(--danger)' }}
                    onClick={() => setPecas(ps => ps.filter((_, j) => j !== i))}>Tirar</button>
                )}
              </div>
              <label style={rotulo}>Descrição</label>
              <input style={campo} list="pecas-lembradas" placeholder="Ex.: Pastilha de freio dianteira" value={p.descricao}
                onChange={e => mudar(i, 'descricao', e.target.value)} />
              <label style={{ ...rotulo, marginTop: 10 }}>NCM (8 números)</label>
              <input style={campo} inputMode="numeric" placeholder="87083090" maxLength={10} value={p.ncm}
                onChange={e => mudar(i, 'ncm', soDigitos(e.target.value).slice(0, 8))} />
              <div style={{ display: 'flex', gap: 10, marginTop: 10 }}>
                <div style={{ flex: 1 }}>
                  <label style={rotulo}>Quantidade</label>
                  <input style={campo} inputMode="decimal" value={p.quantidade} onChange={e => mudar(i, 'quantidade', e.target.value)} />
                </div>
                <div style={{ flex: 2 }}>
                  <label style={rotulo}>Valor de cada (R$)</label>
                  <input style={campo} inputMode="decimal" placeholder="0,00" value={p.valor} onChange={e => mudar(i, 'valor', e.target.value)} />
                </div>
              </div>
              <label style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 12, fontSize: 15 }}>
                <input type="checkbox" style={{ width: 22, height: 22 }} checked={p.st} onChange={e => mudar(i, 'st', e.target.checked)} />
                Peça com substituição tributária (ICMS já pago na compra)
              </label>
              <div style={{ textAlign: 'right', marginTop: 8, fontSize: 14, color: 'var(--text-muted)' }}>
                Subtotal: {fmtBRL(Math.round(numero(p.quantidade) * numero(p.valor) * 100) / 100)}
              </div>
            </div>
          ))}

          <button className="btn btn-secondary" style={{ width: '100%', padding: 12, fontSize: 15 }}
            onClick={() => setPecas(ps => [...ps, pecaVazia()])}>+ Adicionar peça</button>

          <label style={{ ...rotulo, marginTop: 16 }}>Forma de pagamento</label>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
            {FORMAS.map(f => (
              <button key={f.v} type="button" onClick={() => setForma(f.v)} className={forma === f.v ? 'btn btn-primary' : 'btn btn-secondary'}
                style={{ padding: 12, fontSize: 15 }}>{f.t}</button>
            ))}
          </div>

          <label style={{ ...rotulo, marginTop: 14 }}>CPF ou CNPJ na nota (opcional)</label>
          <input style={campo} inputMode="numeric" placeholder="Só se o cliente pedir" value={cpf} onChange={e => setCpf(soDigitos(e.target.value).slice(0, 14))} />

          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', margin: '16px 0 10px', fontSize: 18 }}>
            <span>Total</span><b>{fmtBRL(total)}</b>
          </div>

          {erro && (
            <div style={{ marginBottom: 10, padding: '10px 12px', borderRadius: 10, fontSize: 14, background: 'var(--danger-bg)', color: 'var(--danger)' }}>{erro}</div>
          )}

          <button className="btn btn-primary" style={{ width: '100%', padding: 16, fontSize: 17 }} disabled={enviando} onClick={emitir}>
            {enviando ? 'Emitindo…' : '🧾 Emitir nota'}
          </button>
        </div>
      )}

      <div className="card">
        <h3 className="re-card-title" style={{ margin: '0 0 10px', fontSize: 16 }}>Últimas notas</h3>
        {!notas.length ? (
          <p style={{ margin: 0, color: 'var(--text-muted)', fontSize: 14 }}>Nenhuma nota ainda.</p>
        ) : notas.slice(0, 30).map(n => {
          const st = STATUS[n.status] ?? STATUS.processando
          const pode30min = n.status === 'autorizada' && Date.now() - new Date(n.created_at).getTime() < 30 * 60 * 1000
          return (
            <div key={n.id} style={{ borderTop: '1px solid var(--border)', padding: '10px 0' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                <span>{n.numero ? `Nº ${n.numero}` : '—'} · {fmtDataHora(n.created_at)}{n.ambiente !== 'producao' ? ' · teste' : ''}</span>
                <b>{fmtBRL(n.valor_total)}</b>
              </div>
              <div style={{ fontSize: 12, color: 'var(--text-muted)', margin: '2px 0 6px' }}>
                {(n.itens_avulsos ?? []).map(it => it.descricao).join(', ')}
              </div>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                <span style={{ padding: '2px 8px', borderRadius: 999, fontSize: 12, fontWeight: 600, color: st.cor, background: st.bg }}>{st.txt}</span>
                {n.danfe_url && n.status === 'autorizada' && (
                  <>
                    <a className="btn btn-secondary btn-sm" href={linkWhatsApp(n, loja, '')} target="_blank" rel="noreferrer">📲 WhatsApp</a>
                    <a className="btn btn-secondary btn-sm" href={n.danfe_url} target="_blank" rel="noreferrer">Ver</a>
                  </>
                )}
                {pode30min && (
                  <button className="btn btn-secondary btn-sm" style={{ color: 'var(--danger)' }} disabled={ocupado === n.id} onClick={() => cancelar(n)}>
                    {ocupado === n.id ? '…' : 'Cancelar'}
                  </button>
                )}
              </div>
              {n.status === 'rejeitada' && n.motivo_rejeicao && (
                <div style={{ fontSize: 12, color: 'var(--danger)', marginTop: 4 }}>{n.motivo_rejeicao}</div>
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
}
