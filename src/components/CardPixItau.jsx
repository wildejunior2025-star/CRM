import { useEffect, useState } from 'react'
import { supabase } from '../lib/supabaseClient'

// PIX ITAÚ (mig 0478/0479) — fica em Loja → Pagamento, abaixo das maquininhas.
//
// A loja NÃO cola senha nenhuma aqui: ela autoriza a FWC Inter dentro do app
// Itaú Empresas, o Itaú avisa o sistema sozinho e o cartão passa a mostrar
// "Conectado". Daí o dono escolhe por onde o PIX da mesa é cobrado:
// Mercado Pago (padrão) ou Itaú (dinheiro cai 100% na conta Itaú da loja).
//
// Enquanto o Pix Itaú estiver em implantação, o cartão só aparece pro super
// admin (ou pra loja que já foi conectada).

export default function CardPixItau({ empresa, perfil, refreshProfile, fechada = false, onAlternar }) {
  const [st, setSt] = useState(null)        // { conectado, pix_provedor, pode_escolher, contas: [...] }
  const [msg, setMsg] = useState(null)      // { tipo: 'ok'|'erro', texto }
  const [ocupado, setOcupado] = useState(false)

  const podeVer = perfil === 'super_admin' || !!empresa?.itau_conectado

  async function carregar() {
    if (!empresa?.id) return
    const { data, error } = await supabase.rpc('itau_status', { p_empresa_id: empresa.id })
    if (error) { setSt({ conectado: false, contas: [] }); return }
    setSt(data)
  }

  useEffect(() => { if (podeVer && !fechada) carregar() }, [podeVer, fechada, empresa?.id]) // eslint-disable-line react-hooks/exhaustive-deps

  if (!podeVer) return null

  async function escolher(provedor) {
    if (ocupado || st?.pix_provedor === provedor) return
    setOcupado(true); setMsg(null)
    const { data, error } = await supabase.rpc('itau_escolher_provedor', { p_empresa_id: empresa.id, p_provedor: provedor })
    if (error || !data?.ok) setMsg({ tipo: 'erro', texto: data?.motivo ?? 'Não deu certo. Tente de novo.' })
    else setMsg({ tipo: 'ok', texto: provedor === 'itau' ? 'Pronto: o PIX da mesa agora é cobrado pelo Itaú.' : 'Pronto: o PIX da mesa volta a ser cobrado pelo Mercado Pago.' })
    await refreshProfile?.()
    await carregar()
    setOcupado(false)
  }

  const ativa = (st?.contas ?? []).find(c => c.situacao === 'ativo')
  const opcao = (valor, titulo, texto) => {
    const marcada = st?.pix_provedor === valor
    return (
      <button type="button" onClick={() => escolher(valor)} disabled={ocupado || !st?.pode_escolher}
        style={{
          flex: '1 1 200px', textAlign: 'left', padding: '12px 14px', borderRadius: 10,
          cursor: st?.pode_escolher ? (ocupado ? 'wait' : 'pointer') : 'default',
          border: marcada ? '2px solid #ec7000' : '1px solid var(--border)',
          background: marcada ? 'rgba(236,112,0,.08)' : 'transparent', color: 'var(--text)',
        }}>
        <div style={{ fontSize: 14, fontWeight: 700 }}>{marcada ? '● ' : '○ '}{titulo}</div>
        <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 4 }}>{texto}</div>
      </button>
    )
  }

  return (
    <div className={'card' + (onAlternar ? ' sec-dobravel' : '') + (fechada ? ' sec-fechada' : '')} style={{ marginBottom: 16 }}>
      <h2 onClick={onAlternar} style={{ fontSize: 16, fontWeight: 700, marginBottom: 4, marginTop: 0 }}>🟠 PIX pelo Itaú</h2>
      <p style={{ fontSize: 13, color: 'var(--text-muted)', marginTop: 0, marginBottom: 14 }}>
        Cobre o <strong>PIX da mesa</strong> direto na conta Itaú da loja: o dinheiro cai na hora e a
        <strong> mesa fecha sozinha</strong> quando o cliente paga.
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
        <div style={{ fontSize: 13, lineHeight: 1.6 }}>
          <div style={{ fontWeight: 700, marginBottom: 6 }}>Como conectar (o dono faz no celular):</div>
          <ol style={{ margin: 0, paddingLeft: 20, color: 'var(--text-muted)' }}>
            <li>Abra o app <strong>Itaú Empresas</strong>.</li>
            <li>Procure a área de <strong>parceiros Pix</strong> e escolha a <strong>FWC Inter</strong>.</li>
            <li>Escolha a chave Pix que vai receber e confirme.</li>
          </ol>
          <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 8 }}>
            Pronto: em poucos segundos este cartão muda pra "Conectado". Nenhuma senha passa por aqui.
          </div>
          {(st.contas ?? []).some(c => c.situacao === 'revogado') && (
            <div style={{ fontSize: 12, color: '#dc2626', marginTop: 8 }}>
              A autorização anterior foi retirada no app do Itaú. Pra voltar, é só autorizar de novo.
            </div>
          )}
        </div>
      ) : (
        <>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginBottom: 12 }}>
            <span style={{ fontSize: 14, fontWeight: 700, color: '#16a34a' }}>● Itaú conectado ✓</span>
            {ativa && (
              <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                {ativa.razao_social ?? ''} · chave {ativa.chave}
                {ativa.ambiente === 'homologacao' ? ' · AMBIENTE DE TESTE' : ''}
              </span>
            )}
          </div>

          <div style={{ fontSize: 13, fontWeight: 700, marginBottom: 8 }}>Por onde cobrar o PIX da mesa?</div>
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
            {opcao('mercadopago', 'Mercado Pago', 'Como já funciona hoje.')}
            {opcao('itau', 'Itaú', 'O dinheiro cai direto na conta Itaú da loja.')}
          </div>
          {!st.pode_escolher && (
            <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 8 }}>Só o dono da loja troca essa opção.</div>
          )}
          <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 10 }}>
            Pra desligar de vez, retire a autorização da FWC Inter no app Itaú Empresas: a loja volta sozinha pro Mercado Pago.
          </div>
        </>
      )}
    </div>
  )
}
