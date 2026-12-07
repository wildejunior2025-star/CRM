import { useEffect, useState } from 'react'
import { supabase } from '../lib/supabaseClient'

// Só aparece pra quem é dono de mais de uma loja (mig 0476). Trocar recarrega a
// tela inteira: toda consulta e tempo real precisam renascer na loja nova.
export default function TrocarLoja({ style }) {
  const [lojas, setLojas] = useState([])
  const [trocando, setTrocando] = useState(false)

  useEffect(() => {
    supabase.rpc('minhas_lojas').then(({ data }) => setLojas(data ?? []))
  }, [])

  if (lojas.length < 2) return null

  async function trocar(id) {
    setTrocando(true)
    const { error } = await supabase.rpc('trocar_loja', { p_empresa: id })
    if (error) { alert(error.message); setTrocando(false); return }
    window.location.reload()
  }

  return (
    <select aria-label="Trocar de loja" disabled={trocando}
      value={lojas.find(l => l.atual)?.id ?? ''} onChange={e => trocar(e.target.value)}
      style={{ padding: '6px 10px', borderRadius: 8, border: '1.5px solid #f59e0b', background: 'var(--surface)', color: 'var(--text)', fontWeight: 700, fontSize: 14, maxWidth: '100%', ...style }}>
      {lojas.map(l => <option key={l.id} value={l.id}>🏪 {l.nome}</option>)}
    </select>
  )
}
