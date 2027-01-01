import { useCallback, useEffect, useMemo, useState } from 'react'
import { supabase } from '../lib/supabaseClient'
import { hojeBR } from '../lib/feriados'
import { faseDaMensalidade, dataCurtaBR, somaDiasYmd, valorPorSemana, vencimentosDoPlano } from '../lib/mensalidade'
import '../components/Page.css'

// Super ADM: cobrança de cada loja (migs 0263/0264). Configura valor e dia,
// mostra quem deve e em que fase está, dá prazo, marca como paga à mão e
// guarda a prova de tudo que o lojista viu ou recebeu.

const fmt = v => Number(v || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })
const DIAS = ['domingo', 'segunda', 'terça', 'quarta', 'quinta', 'sexta', 'sábado']
const FASE = {
  sem_cobranca: { txt: 'Sem cobrança', cor: 'var(--text-muted)' },
  em_dia:       { txt: 'Em dia', cor: '#16a34a' },
  vence_hoje:   { txt: 'Vence hoje', cor: '#d97706' },
  carencia:     { txt: 'Atrasada (carência)', cor: '#dc2626' },
  prazo:        { txt: 'Prazo combinado', cor: '#7c3aed' },
  liberado:     { txt: '"Já paguei" (1h)', cor: '#7c3aed' },
  bloqueio:     { txt: 'BLOQUEADA', cor: '#fff', fundo: '#dc2626' },
}
const AVISO = {
  faixa_vence_hoje: 'Viu o aviso de vencimento', faixa_carencia: 'Viu o aviso de atraso', popup: 'Viu o pop-up de bloqueio',
  bloqueio_funcionario: 'Funcionário bloqueado', whatsapp_atraso: 'WhatsApp: atraso', whatsapp_bloqueio: 'WhatsApp: bloqueio', whatsapp_link: 'WhatsApp: link de pagamento', whatsapp_link_auto: 'WhatsApp: link automático', whatsapp_link_falha: 'WhatsApp: link NÃO saiu',
  termo_aceito: 'Aceitou o termo', ja_paguei: 'Clicou "já paguei"', pix_gerado: 'Gerou PIX', pagou: 'Pagou',
  cartao_cadastrado: 'Cadastrou cartão', prazo: 'Prazo dado',
}

export default function SuperAdminMensalidades() {
  const [dados, setDados] = useState(null)
  const [aberta, setAberta] = useState(null)
  const hoje = hojeBR()

  const carregar = useCallback(async () => {
    await supabase.rpc('mensalidade_atualizar_todas')
    const [emp, cfg, cob, av, exc] = await Promise.all([
      supabase.from('empresas').select('id, nome, status, telefone_contato, horarios_funcionamento, feriados_fecha').order('nome'),
      supabase.from('mensalidade_config').select('*'),
      // As pagas vêm todas (é o histórico); o resto só dos últimos 120 dias.
      supabase.from('mensalidade_cobrancas').select('id, empresa_id, vencimento, referencia, valor, status, pago_em, valor_pago, forma, observacao, comprovante_path')
        .or(`status.eq.paga,vencimento.gte.${somaDiasYmd(hoje, -120)}`).order('vencimento'),
      supabase.from('mensalidade_avisos').select('id, empresa_id, tipo, quem, detalhe, created_at')
        .order('created_at', { ascending: false }).limit(600),
      supabase.from('dias_excecao').select('empresa_id, data, aberto, periodos, motivo')
        .gte('data', somaDiasYmd(hoje, -60)).lte('data', somaDiasYmd(hoje, 45)),
    ])
    setDados({
      empresas: emp.data ?? [], config: Object.fromEntries((cfg.data ?? []).map(c => [c.empresa_id, c])),
      cobrancas: cob.data ?? [], avisos: av.data ?? [], excecoes: exc.data ?? [],
    })
  }, [hoje])

  useEffect(() => { carregar() }, [carregar])

  const linhas = useMemo(() => {
    if (!dados) return []
    return dados.empresas.map(e => {
      const cfg = dados.config[e.id]
      const abertas = dados.cobrancas.filter(c => c.empresa_id === e.id && c.status === 'aberta')
      const vencidas = abertas.filter(c => c.vencimento <= hoje)
      const excecoes = Object.fromEntries(dados.excecoes.filter(x => x.empresa_id === e.id).map(x => [x.data, x]))
      const situacao = cfg?.ativa ? {
        ativa: true, hoje, mais_antiga_vencida: vencidas[0]?.vencimento ?? null,
        carencia_dias: cfg.carencia_dias, prazo_ate: cfg.prazo_ate,
        liberado_ate: cfg.liberado_ate && new Date(cfg.liberado_ate) > new Date() ? cfg.liberado_ate : null,
      } : null
      const estado = faseDaMensalidade(situacao, { grade: e.horarios_funcionamento, excecoes, fechaFeriado: !!e.feriados_fecha })
      const avisos = dados.avisos.filter(a => a.empresa_id === e.id)
      const ultimoVisto = avisos.find(a => ['faixa_vence_hoje', 'faixa_carencia', 'popup'].includes(a.tipo))
      return { e, cfg, abertas, vencidas, total: vencidas.reduce((s, c) => s + Number(c.valor), 0), estado, avisos, ultimoVisto,
        pagas: dados.cobrancas.filter(c => c.empresa_id === e.id && c.status === 'paga')
          .sort((a, b) => String(b.pago_em ?? '').localeCompare(String(a.pago_em ?? ''))) }
    }).sort((a, b) => (b.total - a.total) || String(a.e.nome).localeCompare(String(b.e.nome)))
  }, [dados, hoje])

  if (!dados) return <div className="empty-state">Carregando...</div>

  const totalAberto = linhas.reduce((s, l) => s + l.total, 0)
  const bloqueadas = linhas.filter(l => l.estado.fase === 'bloqueio').length

  return (
    <div>
      <div className="page-header"><h1>Mensalidades</h1></div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: 12, marginBottom: 16 }}>
        <Resumo titulo="Em aberto (vencido)" valor={fmt(totalAberto)} cor="#dc2626" />
        <Resumo titulo="Lojas bloqueadas agora" valor={bloqueadas} cor={bloqueadas ? '#dc2626' : 'var(--text)'} />
        <Resumo titulo="Lojas com cobrança ligada" valor={linhas.filter(l => l.cfg?.ativa).length} />
        <Resumo titulo="Receita por semana (ligadas)" valor={fmt(linhas.filter(l => l.cfg?.ativa).reduce((s, l) =>
          s + valorPorSemana(l.cfg), 0))} />
      </div>

      <div className="card" style={{ padding: 0, overflowX: 'auto' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13.5, minWidth: 760 }}>
          <thead>
            <tr style={{ textAlign: 'left', color: 'var(--text-muted)', fontSize: 12 }}>
              <th style={th}>Loja</th><th style={th}>Plano</th><th style={th}>Em aberto</th><th style={th}>Situação</th><th style={th}>Último aviso visto</th><th style={th}></th>
            </tr>
          </thead>
          <tbody>
            {linhas.map(l => (
              <FragmentoLoja key={l.e.id} l={l} hoje={hoje} aberta={aberta === l.e.id}
                alternar={() => setAberta(aberta === l.e.id ? null : l.e.id)} recarregar={carregar} />
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}

function FragmentoLoja({ l, hoje, aberta, alternar, recarregar }) {
  const { e, cfg, estado } = l
  const fase = FASE[estado.fase] ?? FASE.sem_cobranca
  const diaSemana = cfg?.inicio ? DIAS[new Date(`${cfg.inicio}T12:00:00`).getDay()] : null
  return (
    <>
      <tr style={{ borderTop: '1px solid var(--border)', cursor: 'pointer' }} onClick={alternar}>
        <td style={td}><strong>{e.nome}</strong><div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>{e.status}</div></td>
        <td style={td}>
          {cfg?.ativa
            ? <>{fmt(cfg.valor)} / {cfg.periodicidade === 'semanal' ? `semana (${diaSemana})` : cfg.periodicidade === 'quinzenal' ? 'quinzena (dia 1 e 15)' : 'mês'}{cfg.mp_assinatura_id ? ' · 💳' : ''}</>
            : <span style={{ color: 'var(--text-muted)' }}>{cfg ? 'Desligada' : 'Não configurada'}</span>}
        </td>
        <td style={td}>{l.vencidas.length ? <strong style={{ color: '#dc2626' }}>{fmt(l.total)} <span style={{ fontWeight: 500 }}>({l.vencidas.length})</span></strong> : '—'}</td>
        <td style={td}>
          <span style={{ fontWeight: 800, color: fase.cor, background: fase.fundo, padding: fase.fundo ? '2px 8px' : 0, borderRadius: 6 }}>{fase.txt}</span>
          {estado.diaBloqueio && estado.fase !== 'bloqueio' && estado.fase !== 'em_dia' && (
            <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>trava na abertura de {dataCurtaBR(estado.diaBloqueio)}</div>
          )}
        </td>
        <td style={td}>
          {l.ultimoVisto
            ? <span style={{ fontSize: 12.5 }}>{new Date(l.ultimoVisto.created_at).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })} · {l.ultimoVisto.quem}</span>
            : <span style={{ color: 'var(--text-muted)' }}>—</span>}
        </td>
        <td style={{ ...td, textAlign: 'right', color: 'var(--primary)', fontWeight: 700 }}>{aberta ? '▲' : '▼'}</td>
      </tr>
      {aberta && (
        <tr><td colSpan={6} style={{ padding: '4px 12px 16px', background: 'var(--surface-hover, rgba(255,255,255,.02))' }}>
          <Detalhe l={l} hoje={hoje} recarregar={recarregar} />
        </td></tr>
      )}
    </>
  )
}

function Detalhe({ l, hoje, recarregar }) {
  const { e, cfg } = l
  const [f, setF] = useState(() => ({
    ativa: cfg?.ativa ?? false, valor: cfg?.valor ?? '', periodicidade: cfg?.periodicidade ?? 'semanal',
    inicio: cfg?.inicio ?? '', carencia_dias: cfg?.carencia_dias ?? 2, desconto_antecipado: cfg?.desconto_antecipado ?? 0,
    observacao: cfg?.observacao ?? '',
  }))
  const [prazo, setPrazo] = useState(cfg?.prazo_ate ?? '')
  const [motivo, setMotivo] = useState(cfg?.prazo_motivo ?? '')
  const [salvando, setSalvando] = useState(false)
  const [msg, setMsg] = useState(null)
  const set = k => ev => setF(v => ({ ...v, [k]: ev.target.type === 'checkbox' ? ev.target.checked : ev.target.value }))

  async function salvar() {
    setSalvando(true); setMsg(null)
    const { error } = await supabase.from('mensalidade_config').upsert({
      empresa_id: e.id, ativa: f.ativa, valor: Number(f.valor) || 0, periodicidade: f.periodicidade,
      inicio: f.inicio || null, carencia_dias: Number(f.carencia_dias) || 0, desconto_antecipado: Number(f.desconto_antecipado) || 0,
      observacao: f.observacao || null, atualizado_em: new Date().toISOString(),
    })
    if (error) { setSalvando(false); setMsg(error.message); return }
    // Mudar o plano NÃO cancela mais cobrança nenhuma (21/09/2026). Antes, ao
    // trocar valor, dia ou periodicidade, as cobranças futuras do plano antigo
    // eram canceladas sozinhas — e a semana que a loja já tinha usado sumia com
    // elas (Zebu, Marajó e CDBom ficaram com 14/09 a 20/09 de graça). A cobrança
    // só sai por decisão sua: "Marcar paga" ou "Cancelar". O que sobrou de um
    // plano anterior aparece marcado na lista "Em aberto".
    setSalvando(false)
    recarregar()
  }

  async function darPrazo() {
    const { error } = await supabase.from('mensalidade_config')
      .update({ prazo_ate: prazo || null, prazo_motivo: motivo || null, atualizado_em: new Date().toISOString() }).eq('empresa_id', e.id)
    if (error) { setMsg(error.message); return }
    await supabase.from('mensalidade_avisos').insert({ empresa_id: e.id, tipo: 'prazo', quem: 'Super ADM',
      detalhe: prazo ? `Prazo até ${dataCurtaBR(prazo)}${motivo ? ` — ${motivo}` : ''}` : 'Prazo removido' })
    recarregar()
  }

  // Popup aberto: { tipo: 'paga' | 'abater', c }
  const [popup, setPopup] = useState(null)

  // Devolve o erro (texto) pro popup mostrar; null = deu certo.
  async function marcarPaga(c, obs, arquivo) {
    const { error } = await supabase.rpc('mensalidade_marcar_paga', { p_cobranca: c.id, p_obs: obs })
    if (error) return error.message
    if (arquivo) {
      const erroUp = await subirComprovante(c, arquivo)
      if (erroUp) { recarregar(); return `Marcada como paga, mas o comprovante não subiu: ${erroUp}` }
    }
    setPopup(null)
    recarregar()
    return null
  }

  // Comprovante de quem pagou direto (PIX, dinheiro). Bucket privado (mig 0275).
  async function subirComprovante(c, arquivo) {
    const ext = (arquivo.name.split('.').pop() || 'jpg').toLowerCase().replace(/[^a-z0-9]/g, '')
    const path = `${c.empresa_id}/${c.id}-${Date.now()}.${ext}`
    const { error } = await supabase.storage.from('mensalidade-comprovantes').upload(path, arquivo, { contentType: arquivo.type || undefined })
    if (error) return error.message
    const { error: e2 } = await supabase.from('mensalidade_cobrancas').update({ comprovante_path: path }).eq('id', c.id)
    if (e2) return e2.message
    // O arquivo antigo (se trocou) sai, pra não acumular lixo no bucket.
    if (c.comprovante_path && c.comprovante_path !== path) {
      await supabase.storage.from('mensalidade-comprovantes').remove([c.comprovante_path])
    }
    return null
  }

  const [anexando, setAnexando] = useState(null)   // id da cobrança subindo comprovante
  async function anexarDepois(c, arquivo) {
    if (!arquivo) return
    setAnexando(c.id); setMsg(null)
    const erro = await subirComprovante(c, arquivo)
    setAnexando(null)
    if (erro) setMsg(`Comprovante não subiu: ${erro}`)
    recarregar()
  }

  async function verComprovante(c) {
    // Abre a aba antes do await: senão o navegador bloqueia como pop-up.
    const aba = window.open('', '_blank')
    const { data, error } = await supabase.storage.from('mensalidade-comprovantes').createSignedUrl(c.comprovante_path, 600)
    if (error || !data?.signedUrl) { aba?.close(); setMsg(error?.message || 'Não achei o comprovante.'); return }
    if (aba) aba.location.href = data.signedUrl
    else window.location.href = data.signedUrl
  }

  // Abate da cobrança o que a FWC consumiu na loja (ou qualquer acerto). O
  // motivo fica escrito na cobrança, com o valor de antes e o de depois.
  async function abater(c, desconto, motivo) {
    const atual = Number(c.valor)
    if (!(desconto > 0)) return 'Digite quanto abater.'
    if (desconto > atual) return `O abatimento (${fmt(desconto)}) é maior que a cobrança (${fmt(atual)}).`
    const novo = Math.round((atual - desconto) * 100) / 100
    const nota = `${dataCurtaBR(hoje)}: abatido ${fmt(desconto)} — ${motivo || 'sem motivo'} (${fmt(atual)} → ${fmt(novo)})`
    const { error } = await supabase.from('mensalidade_cobrancas')
      .update({ valor: novo, observacao: c.observacao ? `${c.observacao} · ${nota}` : nota })
      .eq('id', c.id).eq('status', 'aberta')
    if (error) return error.message
    // Abateu tudo: a cobrança está quitada.
    if (novo === 0) await supabase.rpc('mensalidade_marcar_paga', { p_cobranca: c.id, p_obs: `Abatimento: ${motivo}` })
    setPopup(null)
    recarregar()
    return null
  }

  // Tira a cobrança de cena sem dizer que foi paga (ex.: sobrou de um plano
  // antigo, ou foi lançada errada). É o único jeito de uma cobrança sumir.
  async function cancelarCobranca(c) {
    if (!window.confirm(`Cancelar "${c.referencia}" (${fmt(c.valor)}) de ${e.nome}?\n\nA loja deixa de dever essa semana. Se ela pagou, use "Marcar paga".`)) return
    const nota = `${dataCurtaBR(hoje)}: cancelada na mão no Super ADM`
    const { error } = await supabase.from('mensalidade_cobrancas')
      .update({ status: 'cancelada', observacao: c.observacao ? `${c.observacao} · ${nota}` : nota })
      .eq('id', c.id).eq('status', 'aberta')
    if (error) { setMsg(error.message); return }
    recarregar()
  }

  // Cobrança em aberto que o plano de hoje não geraria: sobra de um plano
  // anterior. Fica marcada, mas só sai se você mandar.
  const doPlano = new Set(vencimentosDoPlano(cfg, [somaDiasYmd(hoje, 7), ...l.abertas.map(c => c.vencimento)].sort().pop() ?? hoje))
  const foraDoPlano = c => !!cfg?.ativa && !!cfg.inicio && c.vencimento >= cfg.inicio && !doPlano.has(c.vencimento)

  const tel = String(e.telefone_contato ?? '').replace(/\D/g, '')
  const textoZap = encodeURIComponent(
    `Olá, ${e.nome}! Aqui é a FWC Inter. A mensalidade do sistema está em aberto: ` +
    l.vencidas.map(c => `${c.referencia} (${fmt(c.valor)})`).join(', ') +
    `. Total ${fmt(l.total)}. Dá pra pagar direto no sistema, em Minha mensalidade, no PIX ou no cartão. Qualquer dúvida é só chamar!`)

  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: 14, paddingTop: 10 }}>
      {popup && (
        <PopupCobranca key={`${popup.tipo}-${popup.c.id}`} tipo={popup.tipo} c={popup.c} loja={e.nome}
          onFechar={() => setPopup(null)} onAbater={abater} onPagar={marcarPaga} />
      )}
      <div>
        <div style={subtitulo}>Cobrança</div>
        <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13.5, fontWeight: 700, marginBottom: 10, cursor: 'pointer' }}>
          <input type="checkbox" checked={f.ativa} onChange={set('ativa')} style={{ width: 18, height: 18 }} /> Cobrança ligada
        </label>
        <div style={duas}>
          <label style={rotulo}>Valor (R$)<input style={campo} type="number" step="0.01" value={f.valor} onChange={set('valor')} /></label>
          <label style={rotulo}>Periodicidade
            <select style={campo} value={f.periodicidade} onChange={set('periodicidade')}>
              <option value="semanal">Semanal</option><option value="quinzenal">Quinzenal (dia 1 e 15)</option><option value="mensal">Mensal</option>
            </select>
          </label>
        </div>
        <div style={duas}>
          <label style={rotulo}>1º vencimento<input style={campo} type="date" value={f.inicio} onChange={set('inicio')} /></label>
          <label style={rotulo}>Carência (dias abertos)<input style={campo} type="number" min="0" max="30" value={f.carencia_dias} onChange={set('carencia_dias')} /></label>
        </div>
        {f.inicio && <div style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 6 }}>
          {f.periodicidade === 'semanal' ? `Vence toda ${DIAS[new Date(`${f.inicio}T12:00:00`).getDay()]}`
            : f.periodicidade === 'quinzenal' ? 'Vence todo dia 1 e dia 15 (o 1º vencimento vai pro próximo dia 1 ou 15)'
            : `Vence todo dia ${f.inicio.slice(8)}`}
        </div>}
        <label style={rotulo}>Desconto se pagar antes (R$)<input style={campo} type="number" step="0.01" value={f.desconto_antecipado} onChange={set('desconto_antecipado')} /></label>
        <label style={rotulo}>Observação<input style={campo} value={f.observacao} placeholder="ex.: inclui computador e impressora" onChange={set('observacao')} /></label>
        <button type="button" disabled={salvando} onClick={salvar} style={botao}>{salvando ? 'Salvando…' : 'Salvar'}</button>
        {msg && <div style={{ color: '#dc2626', fontSize: 12.5, marginTop: 6 }}>{msg}</div>}
        {cfg?.termo_aceito_em && <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 8 }}>✓ Termo aceito em {new Date(cfg.termo_aceito_em).toLocaleString('pt-BR')}</div>}
      </div>

      <div>
        <div style={subtitulo}>Em aberto</div>
        {!l.abertas.length && <div style={{ fontSize: 13, color: 'var(--text-muted)' }}>Nada em aberto.</div>}
        {l.abertas.map(c => (
          <div key={c.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, padding: '6px 0', borderBottom: '1px dashed var(--border)', fontSize: 13 }}>
            <span>{c.referencia}<br /><span style={{ color: c.vencimento <= hoje ? '#dc2626' : 'var(--text-muted)', fontSize: 12 }}>vence {dataCurtaBR(c.vencimento)} · {fmt(c.valor)}</span>
              {/abatido/.test(c.observacao ?? '') && (
                <span style={{ display: 'block', color: 'var(--text-muted)', fontSize: 11.5 }}>
                  {c.observacao.split(' · ').filter(s => s.includes('abatido')).join(' · ')}
                </span>
              )}
              {foraDoPlano(c) && (
                <span style={{ display: 'block', color: '#d97706', fontSize: 11.5 }}>sobrou do plano anterior</span>
              )}
            </span>
            <span style={{ display: 'flex', gap: 6 }}>
              <button type="button" onClick={() => setPopup({ tipo: 'abater', c })} style={botaoPequeno}>Abater</button>
              <button type="button" onClick={() => setPopup({ tipo: 'paga', c })} style={botaoPequeno}>Marcar paga</button>
              <button type="button" onClick={() => cancelarCobranca(c)} style={{ ...botaoPequeno, color: '#dc2626' }}>Cancelar</button>
            </span>
          </div>
        ))}
        {l.vencidas.length > 0 && tel && (
          <a href={`https://wa.me/${tel.startsWith('55') ? tel : `55${tel}`}?text=${textoZap}`} target="_blank" rel="noreferrer"
            style={{ ...botao, display: 'block', textAlign: 'center', textDecoration: 'none', marginTop: 10, background: '#16a34a' }}>
            Cobrar no WhatsApp
          </a>
        )}
        {cfg?.link_token && <CobrarWhatsApp key={`${e.id}-${cfg.zap_auto}-${(cfg.zap_telefones ?? [cfg.zap_telefone]).join()}`} loja={e} cfg={cfg} temAberta={l.abertas.length > 0} recarregar={recarregar} telInicial={tel} />}
        <div style={{ ...subtitulo, marginTop: 14 }}>Dar prazo</div>
        <div style={duas}>
          <input style={campo} type="date" value={prazo} onChange={ev => setPrazo(ev.target.value)} />
          <input style={campo} placeholder="motivo" value={motivo} onChange={ev => setMotivo(ev.target.value)} />
        </div>
        <button type="button" onClick={darPrazo} style={{ ...botao, background: '#7c3aed' }}>{prazo ? 'Salvar prazo' : 'Tirar prazo'}</button>
      </div>

      <div>
        <div style={subtitulo}>Histórico de pagamentos</div>
        {!l.pagas.length && <div style={{ fontSize: 13, color: 'var(--text-muted)' }}>Nenhum pagamento ainda.</div>}
        {l.pagas.length > 0 && (
          <div style={{ fontSize: 12.5, color: 'var(--text-muted)', marginBottom: 6 }}>
            Total recebido: <strong style={{ color: '#16a34a' }}>{fmt(l.pagas.reduce((s, c) => s + Number(c.valor_pago ?? c.valor), 0))}</strong>
          </div>
        )}
        <div style={{ maxHeight: 320, overflowY: 'auto' }}>
          {l.pagas.map(c => {
            const notas = String(c.observacao ?? '').split(' · ').filter(s => /abatido|^Pago:/.test(s))
            return (
              <div key={c.id} style={{ padding: '8px 0', borderBottom: '1px dashed var(--border)', fontSize: 13 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'baseline' }}>
                  <span style={{ fontWeight: 700 }}>{c.referencia}</span>
                  <strong style={{ color: '#16a34a', whiteSpace: 'nowrap' }}>{fmt(c.valor_pago ?? c.valor)}</strong>
                </div>
                <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                  Pago em {c.pago_em ? new Date(c.pago_em).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—'}
                  {' · '}{c.forma === 'manual' ? 'marcado à mão' : c.forma ?? '—'}
                </div>
                {notas.length > 0 && <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>{notas.join(' · ')}</div>}
                <div style={{ display: 'flex', gap: 6, marginTop: 5, flexWrap: 'wrap' }}>
                  {c.comprovante_path && (
                    <button type="button" onClick={() => verComprovante(c)} style={botaoPequeno}>📎 Ver comprovante</button>
                  )}
                  <label style={{ ...botaoPequeno, display: 'inline-block', cursor: anexando === c.id ? 'wait' : 'pointer' }}>
                    {anexando === c.id ? 'Subindo…' : c.comprovante_path ? 'Trocar' : '📎 Anexar comprovante'}
                    <input type="file" accept="image/*,application/pdf" style={{ display: 'none' }} disabled={anexando === c.id}
                      onChange={ev => { anexarDepois(c, ev.target.files?.[0]); ev.target.value = '' }} />
                  </label>
                </div>
              </div>
            )
          })}
        </div>
      </div>

      <div>
        <div style={subtitulo}>Prova dos avisos</div>
        {!l.avisos.length && <div style={{ fontSize: 13, color: 'var(--text-muted)' }}>Nenhum aviso ainda.</div>}
        <div style={{ maxHeight: 280, overflowY: 'auto' }}>
          {l.avisos.slice(0, 40).map(a => (
            <div key={a.id} style={{ fontSize: 12.5, padding: '5px 0', borderBottom: '1px dashed var(--border)' }}>
              <strong>{AVISO[a.tipo] ?? a.tipo}</strong> · {new Date(a.created_at).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}
              <div style={{ color: 'var(--text-muted)' }}>{a.quem}{a.detalhe ? ` — ${a.detalhe}` : ''}</div>
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}

// Cobrança automática pelo WhatsApp da FWC: com a chave ligada, todo dia às 8h o
// sistema manda o link de pagamento (/pagar/:token) pro número guardado, uma vez
// por cobrança vencida. Só as lojas que o Super ADM ligar.
function CobrarWhatsApp({ loja, cfg, temAberta, recarregar, telInicial }) {
  const mascara = t => {
    const d = String(t ?? '').replace(/\D/g, '').replace(/^55(?=\d{10,11}$)/, '').slice(0, 11)
    return d.length > 6 ? `(${d.slice(0, 2)}) ${d.slice(2, d.length - 4)}-${d.slice(-4)}` : d.length > 2 ? `(${d.slice(0, 2)}) ${d.slice(2)}` : d
  }
  // Só os dígitos, sem o 55 do país (quem digita copiando do WhatsApp traz o 55
  // junto, e aí (84) 9999-9999 e 5584999999999 virariam dois cadastros do mesmo
  // telefone — duas cobranças pra mesma pessoa).
  const soDigitos = t => {
    let d = String(t ?? '').replace(/\D/g, '')
    if (d.startsWith('55') && d.length > 11) d = d.slice(2)
    return d.slice(0, 11)
  }
  const [ligado, setLigado] = useState(!!cfg.zap_auto)
  // Lista nova; nas lojas antigas, o número único vira o primeiro da lista.
  const [numeros, setNumeros] = useState(() => {
    const brutos = cfg.zap_telefones?.length ? cfg.zap_telefones : [cfg.zap_telefone || telInicial]
    return [...new Set(brutos.map(soDigitos).filter(d => d.length >= 10))]
  })
  const [novo, setNovo] = useState('')
  const [salvando, setSalvando] = useState(false)
  const [enviando, setEnviando] = useState(false)
  const [res, setRes] = useState(null)   // { ok, texto }
  const novoOk = soDigitos(novo).length >= 10
  const temNumero = numeros.length > 0

  function adicionar() {
    const d = soDigitos(novo)
    if (d.length < 10) return
    if (numeros.includes(d)) { setNovo(''); setRes({ ok: false, texto: 'Esse número já está na lista.' }); return }
    setNumeros([...numeros, d]); setNovo(''); setRes(null)
  }

  async function salvar() {
    setSalvando(true); setRes(null)
    const { error } = await supabase.from('mensalidade_config')
      .update({
        zap_auto: ligado,
        zap_telefones: numeros.length ? numeros : null,
        // zap_telefone continua existindo (é o que o código antigo lê): fica
        // sempre com o primeiro da lista.
        zap_telefone: numeros[0] ?? null,
        atualizado_em: new Date().toISOString(),
      }).eq('empresa_id', loja.id)
    setSalvando(false)
    if (error) { setRes({ ok: false, texto: error.message }); return }
    setRes({
      ok: true,
      texto: ligado
        ? `Ligado: o link sai sozinho às 8h pra ${numeros.length} ${numeros.length === 1 ? 'número' : 'números'} quando a cobrança vencer.`
        : 'Desligado.',
    })
    recarregar()
  }

  async function enviarAgora() {
    const lista = numeros.map(mascara).join(', ')
    if (!window.confirm(`Mandar o link de pagamento agora pra ${numeros.length === 1 ? lista : `${numeros.length} números: ${lista}`}?`)) return
    setEnviando(true); setRes(null)
    const { data: { session } } = await supabase.auth.getSession()
    try {
      const r = await fetch(`${import.meta.env.VITE_SUPABASE_URL}/functions/v1/mensalidade`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session?.access_token ?? ''}` },
        body: JSON.stringify({ action: 'enviar_link', empresa_id: loja.id, telefones: numeros }),
      }).then(x => x.json())
      if (r?.error) setRes({ ok: false, texto: r.error })
      else {
        const foram = (r.para ?? []).map(mascara).join(', ')
        const falhou = (r.falhas ?? []).length ? ` · não foi em ${r.falhas.length}` : ''
        setRes({ ok: true, texto: `Enviado pro ${foram} ✓${falhou}` })
        recarregar()
      }
    } catch {
      setRes({ ok: false, texto: 'Sem resposta do servidor.' })
    }
    setEnviando(false)
  }

  return (
    <div style={{ marginTop: 12, padding: 12, borderRadius: 10, border: '1px solid var(--border)' }}>
      <div style={subtitulo}>Cobrança automática no WhatsApp</div>
      <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13.5, fontWeight: 700, marginBottom: 8, cursor: 'pointer' }}>
        <input type="checkbox" checked={ligado} onChange={ev => setLigado(ev.target.checked)} style={{ width: 18, height: 18 }} />
        Mandar o link do PIX sozinho
      </label>
      <div style={rotulo}>Quem recebe a cobrança</div>
      {numeros.map(d => (
        <div key={d} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, padding: '6px 10px', marginBottom: 4, borderRadius: 8, border: '1px solid var(--border)' }}>
          <span style={{ fontSize: 13.5, fontWeight: 700 }}>{mascara(d)}</span>
          <button type="button" title="Tirar da lista" onClick={() => { setNumeros(numeros.filter(x => x !== d)); setRes(null) }}
            style={{ ...botaoPequeno, color: '#dc2626' }}>Tirar</button>
        </div>
      ))}
      {!temNumero && (
        <div style={{ fontSize: 12.5, color: '#d97706', marginBottom: 6 }}>Nenhum responsável cadastrado.</div>
      )}
      <div style={{ display: 'flex', gap: 6, marginTop: 6 }}>
        <input style={{ ...campo, flex: 1 }} inputMode="tel" placeholder="(84) 99999-9999" value={novo}
          onChange={ev => setNovo(mascara(ev.target.value))}
          onKeyDown={ev => { if (ev.key === 'Enter') { ev.preventDefault(); adicionar() } }} />
        <button type="button" disabled={!novoOk} onClick={adicionar}
          style={{ ...botaoPequeno, opacity: novoOk ? 1 : 0.5, whiteSpace: 'nowrap' }}>+ Adicionar</button>
      </div>
      <div style={{ fontSize: 11.5, color: 'var(--text-muted)', margin: '8px 0' }}>
        Pode cadastrar mais de um responsável (sócios, ou quem paga sem mexer no sistema): todos recebem a mesma
        cobrança. Sai pelo WhatsApp da FWC, às 8h, uma vez por cobrança vencida. Quando a loja paga, para sozinho.
        <strong> Depois de mexer na lista, clique em Salvar.</strong>
      </div>
      <button type="button" disabled={salvando || (ligado && !temNumero)} onClick={salvar}
        style={{ ...botao, background: '#16a34a', opacity: salvando || (ligado && !temNumero) ? 0.5 : 1 }}>
        {salvando ? 'Salvando…' : 'Salvar'}
      </button>
      {temAberta && temNumero && (
        <button type="button" disabled={enviando} onClick={enviarAgora}
          style={{ ...botaoPequeno, width: '100%', marginTop: 6, padding: '7px 0' }}>
          {enviando ? 'Enviando…' : 'Mandar o link agora (teste)'}
        </button>
      )}
      {res && <div style={{ marginTop: 8, fontSize: 12.5, fontWeight: 700, color: res.ok ? '#16a34a' : '#dc2626' }}>{res.texto}</div>}
    </div>
  )
}

// Popup de Abater / Marcar paga (no lugar do window.prompt do navegador).
function PopupCobranca({ tipo, c, loja, onFechar, onAbater, onPagar }) {
  const abatendo = tipo === 'abater'
  const [valor, setValor] = useState('')
  // Marcar paga abre VAZIO: antes vinha 'PIX direto' e o Wilde confirmava sem mudar
  // mesmo quando era em mãos, e o fechamento do mês procurava no extrato um Pix que
  // nunca existiu (Branka 29/12). Agora tem que escolher a forma.
  const [texto, setTexto] = useState(abatendo ? 'Compra na loja' : '')
  const [erro, setErro] = useState(null)
  const [arquivo, setArquivo] = useState(null)
  const [salvando, setSalvando] = useState(false)
  const atual = Number(c.valor)
  const desconto = Math.round((parseFloat(String(valor).replace(/[^0-9,.]/g, '').replace(',', '.')) || 0) * 100) / 100
  const novo = Math.max(0, Math.round((atual - desconto) * 100) / 100)

  useEffect(() => {
    const esc = ev => { if (ev.key === 'Escape') onFechar() }
    window.addEventListener('keydown', esc)
    return () => window.removeEventListener('keydown', esc)
  }, [onFechar])

  async function confirmar(ev) {
    ev.preventDefault()
    setSalvando(true); setErro(null)
    const e = abatendo ? await onAbater(c, desconto, texto.trim()) : await onPagar(c, texto.trim(), arquivo)
    setSalvando(false)
    if (e) setErro(e)
  }

  return (
    <div className="modal-overlay" onClick={onFechar} style={{ background: 'rgba(0,0,0,.55)', backdropFilter: 'blur(2px)', padding: 16 }}>
      <form className="modal" onClick={ev => ev.stopPropagation()} onSubmit={confirmar}
        style={{ maxWidth: 420, padding: '24px 24px 20px', borderRadius: 16 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 16 }}>
          <div style={{ width: 42, height: 42, borderRadius: 12, display: 'grid', placeItems: 'center', fontSize: 22, flexShrink: 0,
            background: abatendo ? 'rgba(124,58,237,.14)' : 'rgba(22,163,74,.14)' }}>{abatendo ? '➖' : '✅'}</div>
          <div style={{ minWidth: 0 }}>
            <div style={{ fontSize: 18, fontWeight: 900 }}>{abatendo ? 'Abater da cobrança' : 'Marcar como paga'}</div>
            <div style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>{loja} · {c.referencia}</div>
          </div>
        </div>

        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', padding: '12px 14px', borderRadius: 12,
          background: 'var(--bg)', border: '1px solid var(--border)', marginBottom: 14 }}>
          <span style={{ fontSize: 13, color: 'var(--text-muted)' }}>Valor da cobrança</span>
          <strong style={{ fontSize: 18 }}>{fmt(atual)}</strong>
        </div>

        {abatendo && (
          <label style={rotulo}>Quanto abater (R$)
            <input autoFocus style={{ ...campo, fontSize: 18, fontWeight: 800, padding: '10px 12px' }} inputMode="decimal"
              placeholder="0,00" value={valor} onChange={ev => setValor(ev.target.value)} />
          </label>
        )}
        {!abatendo && (
          <div style={{ display: 'flex', gap: 6, marginBottom: 8, flexWrap: 'wrap' }}>
            {[['em mãos', '💵 Em mãos'], ['PIX direto na conta da FWC', '🏦 PIX na conta da FWC'], ['PIX em outra conta', '📱 PIX em outra conta']].map(([v, r]) => (
              <button key={v} type="button" onClick={() => setTexto(v)}
                style={{ flex: '1 1 30%', padding: '10px 8px', borderRadius: 10, fontSize: 12.5, fontWeight: 800, cursor: 'pointer',
                  border: `1.5px solid ${texto === v ? '#16a34a' : 'var(--border)'}`,
                  background: texto === v ? 'rgba(22,163,74,.12)' : 'transparent', color: 'var(--text)' }}>{r}</button>
            ))}
          </div>
        )}
        <label style={rotulo}>{abatendo ? 'Motivo' : 'Como foi pago (escolha acima ou escreva)'}
          <input style={campo} value={texto} onChange={ev => setTexto(ev.target.value)} />
        </label>

        {!abatendo && (
          <label style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '11px 14px', borderRadius: 12, cursor: 'pointer',
            border: `1.5px dashed ${arquivo ? '#16a34a' : 'var(--border)'}`, background: arquivo ? 'rgba(22,163,74,.08)' : 'transparent',
            fontSize: 13.5, fontWeight: 600, marginTop: 2 }}>
            <span style={{ fontSize: 20 }}>{arquivo ? '✅' : '📎'}</span>
            <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {arquivo ? arquivo.name : 'Anexar comprovante (foto ou PDF, opcional)'}
            </span>
            <input type="file" accept="image/*,application/pdf" style={{ display: 'none' }}
              onChange={ev => setArquivo(ev.target.files?.[0] ?? null)} />
          </label>
        )}

        {abatendo && desconto > 0 && (
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', padding: '10px 14px', borderRadius: 12, marginTop: 4,
            background: desconto > atual ? 'rgba(220,38,38,.10)' : 'rgba(22,163,74,.10)',
            border: `1px solid ${desconto > atual ? 'rgba(220,38,38,.35)' : 'rgba(22,163,74,.35)'}` }}>
            <span style={{ fontSize: 13 }}>{desconto > atual ? 'Maior que a cobrança' : novo === 0 ? 'Fica quitada' : 'Fica devendo'}</span>
            <strong style={{ fontSize: 18, color: desconto > atual ? '#dc2626' : '#16a34a' }}>{desconto > atual ? '—' : fmt(novo)}</strong>
          </div>
        )}

        {erro && <div style={{ color: '#dc2626', fontSize: 12.5, marginTop: 10 }}>{erro}</div>}

        <div style={{ display: 'flex', gap: 8, marginTop: 18 }}>
          <button type="button" onClick={onFechar}
            style={{ ...botao, background: 'transparent', color: 'var(--text)', border: '1px solid var(--border)' }}>Cancelar</button>
          <button type="submit" disabled={salvando || (abatendo ? (!(desconto > 0) || desconto > atual) : !texto.trim())}
            style={{ ...botao, background: abatendo ? '#7c3aed' : '#16a34a',
              opacity: salvando || (abatendo ? (!(desconto > 0) || desconto > atual) : !texto.trim()) ? 0.5 : 1 }}>
            {salvando ? 'Salvando…' : abatendo ? 'Abater' : 'Marcar paga'}
          </button>
        </div>
      </form>
    </div>
  )
}

function Resumo({ titulo, valor, cor }) {
  return (
    <div className="card" style={{ padding: '14px 16px' }}>
      <div style={{ fontSize: 11.5, fontWeight: 700, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '.04em' }}>{titulo}</div>
      <div style={{ fontSize: 22, fontWeight: 900, marginTop: 4, color: cor ?? 'var(--text)' }}>{valor}</div>
    </div>
  )
}

const th = { padding: '10px 12px', fontWeight: 700 }
const td = { padding: '10px 12px', verticalAlign: 'top' }
const subtitulo = { fontSize: 12, fontWeight: 800, textTransform: 'uppercase', letterSpacing: '.04em', color: 'var(--text-muted)', marginBottom: 8 }
const rotulo = { display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12, fontWeight: 600, marginBottom: 8 }
const duas = { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }
const campo = { width: '100%', padding: '8px 10px', borderRadius: 8, border: '1.5px solid var(--border)', background: 'var(--bg)', color: 'var(--text)', fontSize: 13.5, minWidth: 0 }
const botao = { width: '100%', padding: '9px 0', borderRadius: 9, border: 'none', cursor: 'pointer', background: 'var(--primary)', color: '#fff', fontWeight: 800, fontSize: 13.5 }
const botaoPequeno = { padding: '5px 10px', borderRadius: 8, border: '1px solid var(--border)', background: 'transparent', color: 'var(--text)', cursor: 'pointer', fontSize: 12, fontWeight: 700, whiteSpace: 'nowrap' }
