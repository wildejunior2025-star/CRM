import { useEffect, useState } from 'react'
import { supabase } from '../lib/supabaseClient'

// Maquininha STONE (Connect Stone 2.0, mig 0477) — fica em Loja → Pagamento,
// logo abaixo da Point do Mercado Pago. Mesmo molde: a loja escolhe o banco de
// cada maquininha, e o botão "Cobrar na maquininha" da mesa serve pras duas.
//
// Três passos pra loja:
//   1. Colar a chave secreta (sk_) da conta dela no Pagar.me + o Stonecode.
//      A chave vai direto pro servidor e nunca mais volta pra tela.
//   2. Cadastrar cada maquininha pelo número de série (etiqueta S/N atrás).
//      A Stone não tem como listar as maquininhas da conta pela API.
//   3. Pronto: no fechamento da mesa aparece "Cobrar na maquininha".
//
// Enquanto a integração não estiver homologada pela Stone, o cartão só aparece
// pro super admin (ou pra loja que já foi conectada por ele).

export default function CardMaquininhaStone({ empresa, perfil, refreshProfile, fechada = false, onAlternar }) {
  const [st, setSt] = useState(null)              // { conectado, stonecode, fluxo, chave_final }
  const [msg, setMsg] = useState(null)            // { tipo: 'ok'|'erro', texto }
  const [ocupado, setOcupado] = useState(false)
  const [sk, setSk] = useState('')
  const [stonecode, setStonecode] = useState('')
  const [serial, setSerial] = useState('')
  const [apelidoNovo, setApelidoNovo] = useState('')
  const [lista, setLista] = useState([])
  const [apelidos, setApelidos] = useState({})

  const podeVer = perfil === 'super_admin' || !!empresa?.stone_conectado
  const dono = ['admin', 'super_admin'].includes(perfil)

  async function chamar(body) {
    const { data, error } = await supabase.functions.invoke('comanda-maquininha', { body })
    const erro = data?.error ?? (error ? (await error.context?.json?.().catch(() => null))?.error ?? 'Não deu certo. Tente de novo.' : null)
    return { data, erro }
  }

  async function carregar() {
    if (!empresa?.id) return
    const { data } = await chamar({ acao: 'stone_status' })
    setSt(data ?? { conectado: false })
    const { data: maqs } = await supabase.from('maquininhas')
      .select('id, terminal_id, apelido, ativa').eq('empresa_id', empresa.id).eq('provedor', 'stone').order('created_at')
    setLista(maqs ?? [])
    setApelidos(Object.fromEntries((maqs ?? []).map(m => [m.id, m.apelido ?? ''])))
  }

  useEffect(() => { if (podeVer && !fechada) carregar() }, [podeVer, fechada, empresa?.id]) // eslint-disable-line react-hooks/exhaustive-deps

  if (!podeVer) return null

  async function conectar() {
    setOcupado(true); setMsg(null)
    const { erro } = await chamar({ acao: 'stone_conectar', secret_key: sk.trim(), stonecode: stonecode.trim(), fluxo: 'listado' })
    if (erro) setMsg({ tipo: 'erro', texto: erro })
    else { setMsg({ tipo: 'ok', texto: 'Stone conectada! Agora cadastre a maquininha pelo número de série.' }); setSk(''); await refreshProfile?.() }
    await carregar()
    setOcupado(false)
  }

  async function desconectar() {
    if (!window.confirm('Desconectar a Stone? As maquininhas Stone somem do botão "Cobrar na maquininha" das mesas.')) return
    setOcupado(true); setMsg(null)
    const { erro } = await chamar({ acao: 'stone_desconectar' })
    setMsg(erro ? { tipo: 'erro', texto: erro } : { tipo: 'ok', texto: 'Stone desconectada.' })
    await refreshProfile?.()
    await carregar()
    setOcupado(false)
  }

  async function cadastrar() {
    setOcupado(true); setMsg(null)
    const { erro } = await chamar({ acao: 'stone_terminal', serial: serial.trim(), apelido: apelidoNovo.trim() })
    if (erro) setMsg({ tipo: 'erro', texto: erro })
    else { setMsg({ tipo: 'ok', texto: 'Maquininha cadastrada.' }); setSerial(''); setApelidoNovo('') }
    await carregar()
    setOcupado(false)
  }

  async function salvarApelido(m) {
    const novo = (apelidos[m.id] ?? '').trim()
    if (novo === (m.apelido ?? '')) return
    await supabase.from('maquininhas').update({ apelido: novo || null }).eq('id', m.id)
    await carregar()
  }

  async function alternarAtiva(m) {
    await supabase.from('maquininhas').update({ ativa: !m.ativa }).eq('id', m.id)
    await carregar()
  }

  const botao = (cor) => ({
    fontSize: 13, fontWeight: 700, padding: '8px 14px', borderRadius: 8, cursor: ocupado ? 'wait' : 'pointer',
    border: cor ? 'none' : '1px solid var(--border)', background: cor ?? 'transparent', color: cor ? '#fff' : 'var(--text-muted)',
  })
  const campo = {
    padding: '8px 10px', borderRadius: 8, border: '1px solid var(--border)',
    background: 'var(--input-bg, var(--bg))', color: 'var(--text)', fontSize: 13,
  }
  // Este card mora dentro do formulário da loja: Enter aqui não pode salvar a loja inteira.
  const semEnter = e => { if (e.key === 'Enter') e.preventDefault() }

  return (
    <div className={'card' + (onAlternar ? ' sec-dobravel' : '') + (fechada ? ' sec-fechada' : '')} style={{ marginBottom: 16 }}>
      <h2 onClick={onAlternar} style={{ fontSize: 16, fontWeight: 700, marginBottom: 4, marginTop: 0 }}>💚 Cobrar na maquininha (Stone)</h2>
      <p style={{ fontSize: 13, color: 'var(--text-muted)', marginTop: 0, marginBottom: 14 }}>
        O garçom aperta <strong>"Cobrar na maquininha"</strong> na mesa, a conta aparece na lista de
        pedidos da maquininha Stone, o cliente paga e a <strong>mesa fecha sozinha</strong>. Pode pagar
        em mais de um cartão: cada um entra como um pagamento. Estorno é feito na própria maquininha.
      </p>

      {msg && (
        <div style={{
          fontSize: 13, fontWeight: 600, padding: '10px 12px', borderRadius: 8, marginBottom: 12,
          background: msg.tipo === 'ok' ? 'rgba(34,197,94,.12)' : 'rgba(239,68,68,.12)',
          color: msg.tipo === 'ok' ? '#16a34a' : '#dc2626',
        }}>{msg.texto}</div>
      )}

      {st === null ? (
        <div style={{ fontSize: 13, color: 'var(--text-muted)' }}>Carregando...</div>
      ) : !st.conectado ? (
        dono ? (
          <div style={{ display: 'grid', gap: 8, maxWidth: 460 }}>
            <label style={{ fontSize: 12.5, fontWeight: 600 }}>
              Chave secreta do Pagar.me (começa com sk_)
              <input type="password" autoComplete="off" value={sk} onChange={e => setSk(e.target.value)} onKeyDown={semEnter}
                placeholder="sk_..." style={{ ...campo, width: '100%', marginTop: 4 }} />
            </label>
            <label style={{ fontSize: 12.5, fontWeight: 600 }}>
              Stonecode da loja
              <input type="text" inputMode="numeric" value={stonecode} onChange={e => setStonecode(e.target.value)} onKeyDown={semEnter}
                placeholder="ex.: 123456789" style={{ ...campo, width: '100%', marginTop: 4 }} />
            </label>
            <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
              A chave fica no Dashboard do Pagar.me → Desenvolvimento → Chaves. Ela vai direto pro servidor e não aparece mais na tela.
            </div>
            <div>
              <button type="button" onClick={conectar} disabled={ocupado || !sk.trim()} style={{ ...botao('#00a868'), fontSize: 14, padding: '10px 18px' }}>
                {ocupado ? 'Conferindo a chave...' : 'Conectar a Stone'}
              </button>
            </div>
          </div>
        ) : (
          <div style={{ fontSize: 13, color: 'var(--text-muted)' }}>Só o dono da loja conecta a Stone.</div>
        )
      ) : (
        <>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginBottom: 12 }}>
            <span style={{ fontSize: 14, fontWeight: 700, color: '#16a34a' }}>● Stone conectada ✓</span>
            <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
              {st.stonecode ? `Stonecode ${st.stonecode} · ` : ''}chave {st.chave_final ?? '—'} · pedidos em lista
            </span>
            {dono && <button type="button" onClick={desconectar} disabled={ocupado} style={botao()}>Desconectar</button>}
          </div>

          {lista.map((m, i) => (
            <div key={m.id} style={{ border: '1px solid var(--border)', borderRadius: 10, padding: 12, marginBottom: 8, opacity: m.ativa ? 1 : .6 }}>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                <input type="text" value={apelidos[m.id] ?? ''} maxLength={30}
                  placeholder={`Apelido (ex.: Caixa, Garçom ${i + 1})`}
                  onChange={e => setApelidos(a => ({ ...a, [m.id]: e.target.value }))}
                  onBlur={() => salvarApelido(m)}
                  onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); e.currentTarget.blur() } }}
                  style={{ ...campo, flex: '1 1 180px' }} />
                <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, cursor: 'pointer' }}>
                  <input type="checkbox" checked={m.ativa} onChange={() => alternarAtiva(m)} />
                  Usar nas mesas
                </label>
              </div>
              <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 6 }}>S/N {m.terminal_id}</div>
            </div>
          ))}

          {dono && (
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginTop: 8 }}>
              <input type="text" value={serial} onChange={e => setSerial(e.target.value)} onKeyDown={semEnter}
                placeholder="Número de série (S/N na etiqueta)" style={{ ...campo, flex: '1 1 200px' }} />
              <input type="text" value={apelidoNovo} maxLength={30} onChange={e => setApelidoNovo(e.target.value)} onKeyDown={semEnter}
                placeholder="Apelido (opcional)" style={{ ...campo, flex: '1 1 140px' }} />
              <button type="button" onClick={cadastrar} disabled={ocupado || !serial.trim()} style={botao('#00a868')}>
                + Cadastrar maquininha
              </button>
            </div>
          )}
        </>
      )}
    </div>
  )
}
