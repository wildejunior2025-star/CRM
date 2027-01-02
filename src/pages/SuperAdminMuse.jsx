import { useEffect, useMemo, useState } from 'react'
import { supabase } from '../lib/supabaseClient'

// Conector do Muse (IA da Meta) para as lojas. Uma conexão por loja (só o dono) e uma
// de super admin pra teste. A chave aparece UMA vez, na hora de gerar; o banco guarda só o hash.
// Tudo passa pela edge function `muse-loja` (só o Super ADM alcança).

const NOMES_ACAO = {
  fechar_loja: 'Fechou a loja', abrir_loja: 'Abriu a loja', mudar_preco: 'Mudou preço', renomear_item: 'Renomeou item',
}

async function chamar(corpo, funcao = 'muse-loja') {
  const { data: { session } } = await supabase.auth.getSession()
  const r = await fetch(`${import.meta.env.VITE_SUPABASE_URL}/functions/v1/${funcao}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session?.access_token ?? ''}` },
    body: JSON.stringify(corpo),
  })
  const j = await r.json().catch(() => ({}))
  if (!r.ok || j.error) throw new Error(j.error || 'Sem resposta do servidor.')
  return j
}

const quando = (iso) => iso
  ? new Date(iso).toLocaleString('pt-BR', { timeZone: 'America/Fortaleza', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })
  : null

function Copiar({ texto, rotulo = 'Copiar' }) {
  const [ok, setOk] = useState(false)
  return (
    <button type="button" className="btn btn-secondary btn-sm" style={{ flexShrink: 0 }} onClick={async () => {
      try { await navigator.clipboard.writeText(texto); setOk(true); setTimeout(() => setOk(false), 2000) } catch { /* sem permissão */ }
    }}>{ok ? '✓ Copiado' : rotulo}</button>
  )
}

export default function SuperAdminMuse() {
  const [estado, setEstado] = useState(null)
  const [empresas, setEmpresas] = useState([])
  const [busca, setBusca] = useState('')
  const [trabalhando, setTrabalhando] = useState(false)
  const [erro, setErro] = useState('')
  const [nova, setNova] = useState(null) // { chave, endereco, titulo, nome }
  const [admin, setAdmin] = useState(null)

  async function carregar() {
    try {
      const [l, a] = await Promise.all([chamar({ action: 'situacao' }), chamar({ action: 'situacao' }, 'muse-admin')])
      setEstado(l); setAdmin(a)
    } catch (e) { setErro(e.message) }
  }
  useEffect(() => {
    carregar()
    supabase.from('empresas').select('id, nome').order('nome').limit(1000).then(({ data }) => setEmpresas(data ?? []))
  }, [])

  const achadas = useMemo(() => {
    const q = busca.trim().toLowerCase()
    if (!q) return []
    const ja = new Set((estado?.lojas ?? []).map(l => l.empresa_id))
    return empresas.filter(e => !ja.has(e.id) && e.nome.toLowerCase().includes(q)).slice(0, 6)
  }, [busca, empresas, estado])

  async function gerarLoja(empresa_id, titulo) {
    const existe = (estado?.lojas ?? []).some(l => l.empresa_id === empresa_id)
    if (existe && !window.confirm('Essa loja já tem conexão. Gerar uma nova desliga a antiga. Continuar?')) return
    setTrabalhando(true); setErro('')
    try {
      const r = await chamar({ action: 'gerar_loja', empresa_id })
      setNova({ chave: r.chave, endereco: r.endereco, titulo: titulo || r.loja })
      setBusca('')
      await carregar()
    } catch (e) { setErro(e.message) }
    setTrabalhando(false)
  }

  async function gerarAdmin() {
    if (admin?.conexao && !window.confirm('Já existe a sua conexão. Gerar uma nova desliga a antiga (o Muse deixa de funcionar até você colar a chave nova). Continuar?')) return
    setTrabalhando(true); setErro('')
    try {
      const r = await chamar({ action: 'gerar' }, 'muse-admin')
      setNova({ chave: r.chave, endereco: r.endereco, titulo: 'Sua conexão (dono do sistema)', nome: 'FWC Gestão' })
      await carregar()
    } catch (e) { setErro(e.message) }
    setTrabalhando(false)
  }

  async function desligarAdmin() {
    if (!window.confirm('Desligar a sua conexão? O Muse deixa de enxergar o Escritório.')) return
    setTrabalhando(true); setErro('')
    try { await chamar({ action: 'revogar' }, 'muse-admin'); await carregar() } catch (e) { setErro(e.message) }
    setTrabalhando(false)
  }

  async function desligar(id, nome) {
    if (!window.confirm(`Desligar a conexão de ${nome}? O Muse dela para de funcionar na hora.`)) return
    setTrabalhando(true); setErro('')
    try { await chamar({ action: 'revogar', id }); await carregar() } catch (e) { setErro(e.message) }
    setTrabalhando(false)
  }

  const lojaNome = (id) => empresas.find(e => e.id === id)?.nome ?? '—'
  const sub = { fontSize: 12, color: 'var(--text-muted)' }

  return (
    <div className="card" style={{ padding: 28, breakInside: 'avoid', marginBottom: 20 }}>
      <h2 style={{ margin: '0 0 4px', fontSize: 16, fontWeight: 700 }}>🤖 Muse nas lojas</h2>
      <p style={{ margin: '0 0 16px', fontSize: 13, color: 'var(--text-muted)' }}>
        Conexões do Muse (IA da Meta). Cada dono de loja liga o dele pra abrir/fechar a loja, mudar preço e renomear item (uma por loja, sem dinheiro, pedido nem cobrança). A sua, de dono do sistema, é separada.
      </p>

      {erro && <div style={{ padding: '8px 12px', borderRadius: 8, fontSize: 13, marginBottom: 12, background: 'rgba(239,68,68,.12)', color: '#dc2626' }}>{erro}</div>}

      {nova && (
        <div style={{ padding: 14, borderRadius: 10, marginBottom: 16, border: '1.5px solid #16a34a', background: 'rgba(34,197,94,.08)' }}>
          <div style={{ fontWeight: 700, fontSize: 14, marginBottom: 4 }}>Conexão criada: {nova.titulo}</div>
          <div style={{ ...sub, marginBottom: 10 }}>A chave só aparece agora. Copie e cole no formulário do Muse. Se perder, gere outra.</div>
          <div style={{ display: 'grid', gap: 8 }}>
            {[['Nome', nova.nome || 'FWC Lojas'], ['Endereço', nova.endereco], ['Chave (Authorization: Bearer)', nova.chave]].map(([rot, val]) => (
              <div key={rot}>
                <div style={sub}>{rot}</div>
                <div style={{ display: 'flex', gap: 8 }}>
                  <div style={{ flex: 1, padding: '6px 10px', borderRadius: 8, fontSize: 12, fontFamily: 'monospace', background: 'var(--bg-secondary)', border: '1px solid var(--border)', wordBreak: 'break-all' }}>{val}</div>
                  <Copiar texto={val} />
                </div>
              </div>
            ))}
          </div>
          <div style={{ ...sub, marginTop: 10 }}>
            Passo a passo: no WhatsApp do celular, abra a conversa com o Muse e mande a mensagem abaixo; quando ele abrir o formulário seguro, cole a chave.
          </div>
          <div style={{ display: 'flex', gap: 8, marginTop: 6 }}>
            <div style={{ flex: 1, padding: '6px 10px', borderRadius: 8, fontSize: 12, background: 'var(--bg-secondary)', border: '1px solid var(--border)' }}>
              {`Quero ligar um conector personalizado. Nome: ${nova.nome || 'FWC Lojas'}. Endereço: ${nova.endereco}. Autenticação: chave no cabeçalho Authorization (Bearer).`}
            </div>
            <Copiar rotulo="Copiar mensagem" texto={`Quero ligar um conector personalizado. Nome: ${nova.nome || 'FWC Lojas'}. Endereço: ${nova.endereco}. Autenticação: chave no cabeçalho Authorization (Bearer).`} />
          </div>
          <button type="button" className="btn btn-secondary btn-sm" style={{ marginTop: 10 }} onClick={() => setNova(null)}>Já copiei, fechar</button>
        </div>
      )}

      {/* Conexão do dono do sistema */}
      <div style={{ padding: 12, borderRadius: 10, border: '1px solid var(--border)', marginBottom: 14 }}>
        <div style={{ fontWeight: 700, fontSize: 13.5 }}>Sua conexão (dono do sistema)</div>
        <div style={{ ...sub, marginBottom: 8 }}>Separada das lojas. O seu Muse enxerga o Escritório: resumo, Caixa de aprovação, equipe e Cérebro, e decide uma tarefa por vez (aprovar, refazer, arquivar). Não mexe em dinheiro.</div>
        {admin?.conexao && (
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 8, fontSize: 13 }}>
            <div style={{ flex: 1 }}>
              <div>Conexão ativa desde {quando(admin.conexao.criada_em)}</div>
              <div style={sub}>{admin.conexao.usada_em ? `Última vez usada: ${quando(admin.conexao.usada_em)}` : 'Ainda não usada'}</div>
            </div>
            <button type="button" className="btn btn-secondary btn-sm" disabled={trabalhando} onClick={desligarAdmin}>Desligar</button>
          </div>
        )}
        <button type="button" className="btn btn-primary btn-sm" disabled={trabalhando} onClick={gerarAdmin}>
          {admin?.conexao ? 'Gerar nova chave' : 'Criar a minha conexão'}
        </button>
      </div>

      {/* Lojas */}
      <div style={{ fontWeight: 700, fontSize: 13.5, marginBottom: 6 }}>Conexões das lojas</div>
      {(estado?.lojas ?? []).length === 0 && <div style={{ ...sub, marginBottom: 8 }}>Nenhuma loja conectada ainda.</div>}
      {(estado?.lojas ?? []).map(c => (
        <div key={c.id} style={{ display: 'flex', gap: 8, alignItems: 'center', padding: '8px 0', borderBottom: '1px solid var(--border)', fontSize: 13 }}>
          <div style={{ flex: 1 }}>
            <div style={{ fontWeight: 600 }}>{c.loja_nome ?? lojaNome(c.empresa_id)}</div>
            <div style={sub}>{c.usada_em ? `Última vez usada: ${quando(c.usada_em)}` : 'Ainda não usada'}</div>
          </div>
          <button type="button" className="btn btn-secondary btn-sm" disabled={trabalhando} onClick={() => gerarLoja(c.empresa_id, c.loja_nome)}>Nova chave</button>
          <button type="button" className="btn btn-secondary btn-sm" disabled={trabalhando} onClick={() => desligar(c.id, c.loja_nome ?? 'loja')}>Desligar</button>
        </div>
      ))}

      <div style={{ marginTop: 12 }}>
        <input value={busca} onChange={e => setBusca(e.target.value)} placeholder="Conectar outra loja: digite o nome" style={{ width: '100%' }} />
        {achadas.map(e => (
          <div key={e.id} style={{ display: 'flex', gap: 8, alignItems: 'center', padding: '6px 0', fontSize: 13 }}>
            <div style={{ flex: 1 }}>{e.nome}</div>
            <button type="button" className="btn btn-primary btn-sm" disabled={trabalhando} onClick={() => gerarLoja(e.id, e.nome)}>Criar conexão</button>
          </div>
        ))}
      </div>

      {(estado?.historico ?? []).length > 0 && (
        <div style={{ marginTop: 18 }}>
          <div style={{ fontWeight: 700, fontSize: 13.5, marginBottom: 6 }}>O que o Muse mexeu (últimas 15)</div>
          {estado.historico.map(h => (
            <div key={h.id} style={{ fontSize: 12.5, padding: '4px 0', borderBottom: '1px solid var(--border)' }}>
              <b>{NOMES_ACAO[h.acao] ?? h.acao}</b> · {lojaNome(h.empresa_id)} · {quando(h.criado_em)}
              {h.depois?.produto && <span style={sub}> · {h.depois.produto}</span>}
              {h.acao === 'renomear_item' && <span style={sub}> · {h.antes?.nome} → {h.depois?.nome}</span>}
              {h.acao === 'mudar_preco' && <span style={sub}> · {h.antes?.preco_venda} → {h.depois?.preco_venda ?? h.depois?.preco_app}</span>}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
