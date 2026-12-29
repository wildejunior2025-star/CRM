import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import { MP_API, tokenPoint, aplicarOrder, lerOrder, motivoLegivel } from '../_shared/mpPoint.ts'
import {
  STONE_API, cabecalhos, contaStone, criarPedido, fecharPedido, conferirPedido, erroLegivel,
} from '../_shared/stoneConnect.ts'

// Provedores (mig 0477): cada maquininha diz de que banco ela é (maquininhas.provedor).
// A tela da mesa não sabe a diferença: manda criar/conferir/cancelar pra cá e
// esta função decide se fala com o Mercado Pago ou com a Stone.
//   mercadopago → API Orders do Point (token OAuth em mercadopago_point_contas)
//   stone       → Connect Stone 2.0 / Pagar.me v5 (sk_ em stone_contas)
//
// Ações só da Stone (Loja → Pagamento → Stone):
//   stone_conectar    → confere a sk_ no Pagar.me e guarda (só o dono)
//   stone_desconectar → apaga a chave
//   stone_terminal    → cadastra a maquininha pelo número de série (a Stone
//                       não tem API que liste as maquininhas da conta)
const MINUTOS_NA_STONE = 15
const SEM_STONE = 'Esta loja ainda não conectou a Stone. O dono conecta em Loja → Pagamento → Stone.'

// COMANDA-MAQUININHA (mig 0447) — cobrar a mesa na maquininha Point da loja.
//
// O garçom aperta "Cobrar na maquininha": isto manda o valor da conta pra Point
// (API Orders do Mercado Pago). O cliente paga na máquina e quem fecha a conta
// é o aviso do MP (mercadopago-webhook, evento "Order") — ou o "conferir" desta
// função, que a tela chama de 15 em 15 s como cinto de segurança. A tela nunca
// marca "pago" sozinha.
//
// Ações:
//   terminais → pergunta ao MP quais maquininhas a conta da loja tem e guarda
//   modo_pdv  → põe a maquininha no modo PDV (recebe cobrança do sistema; ela reinicia)
//   criar     → manda a cobrança pra maquininha
//   conferir  → pergunta ao MP como está a cobrança
//   cancelar  → tira a cobrança da tela da maquininha

const SUPABASE_URL  = Deno.env.get('SUPABASE_URL')!
const SUPABASE_KEY  = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
const SUPABASE_ANON = Deno.env.get('SUPABASE_ANON_KEY')!

// Tempo que a cobrança fica esperando na maquininha. Passou disso sem pagar,
// o MP expira e a mesa volta a poder cobrar de novo.
const MINUTOS_NA_MAQUININHA = 10

const CORS = {
  'Access-Control-Allow-Origin':  '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}
const json = (d: unknown, status = 200) =>
  new Response(JSON.stringify(d), { status, headers: { ...CORS, 'Content-Type': 'application/json' } })

// deno-lint-ignore no-explicit-any
type SB = any

const SEM_CONEXAO = 'Esta loja ainda não conectou a maquininha do Mercado Pago. Conecte em Loja → Pagamento.'

// Mesma conta do comanda-pix: quanto a mesa deve, contado AQUI e não na tela.
async function valorDaComanda(sb: SB, comandaId: string, empresaId: string, aplicarTaxa: boolean) {
  const { data: itens } = await sb.from('comanda_itens')
    .select('preco_unitario, quantidade, isento_taxa').eq('comanda_id', comandaId)
  const soma = (lista: { preco_unitario: number; quantidade: number }[]) =>
    lista.reduce((s, i) => s + Number(i.preco_unitario ?? 0) * Number(i.quantidade ?? 1), 0)
  const subtotal = soma(itens ?? [])
  const base = soma((itens ?? []).filter((i: { isento_taxa?: boolean }) => i.isento_taxa !== true))
  const { data: emp } = await sb.from('empresas').select('taxa_servico_pct, nome').eq('id', empresaId).maybeSingle()
  const pct = Number(emp?.taxa_servico_pct ?? 0)
  const taxa = aplicarTaxa ? Math.round(base * pct / 100 * 100) / 100 : 0
  return { total: Math.round((subtotal + taxa) * 100) / 100, empresaNome: emp?.nome ?? 'Loja' }
}

// Quem chamou, e de que loja. A empresa vem do perfil, nunca do corpo da chamada.
async function quemChamou(sb: SB, sbUser: SB) {
  const { data: { user } } = await sbUser.auth.getUser()
  if (!user) return null
  const { data: p } = await sb.from('profiles').select('empresa_id, perfil').eq('id', user.id).maybeSingle()
  if (!p?.empresa_id) return null
  return { userId: user.id as string, empresaId: p.empresa_id as string, perfil: String(p.perfil ?? '') }
}

// Quanto mandar pra maquininha: o que falta da conta (ou o valor pedido, se
// couber). Vale pros dois bancos — a regra é uma só.
// deno-lint-ignore no-explicit-any
async function quantoCobrar(sb: SB, body: any, com: any, aplicarTaxa: boolean):
  Promise<{ erro: string } | { total: number; empresaNome: string; valorCobrar: number; rotulo: string }> {
  const { total, empresaNome } = await valorDaComanda(sb, com.id, com.empresa_id, aplicarTaxa)
  if (!(total > 0)) return { erro: 'A conta está zerada.' }

  // O que já está aberto ou pago nesta mesa (PIX e maquininha somam juntos).
  const { data: jaTem } = await sb.from('comanda_pix_cobrancas')
    .select('valor').eq('comanda_id', com.id).in('status', ['pendente', 'pago'])
  const jaCobrado = (jaTem ?? []).reduce((s: number, c: { valor: number }) => s + Number(c.valor ?? 0), 0)

  const pedido = Number(body.valor ?? 0)
  const valorCobrar = Math.round((pedido > 0 ? pedido : total - jaCobrado) * 100) / 100
  if (valorCobrar <= 0) return { erro: 'Esta mesa já tem cobrança cobrindo a conta inteira.' }
  if (jaCobrado + valorCobrar > total + 0.05) {
    return { erro: `Passa do total: a conta é ${total.toFixed(2)} e já tem ${jaCobrado.toFixed(2)} cobrado. Cabe no máximo ${(total - jaCobrado).toFixed(2)}.` }
  }

  let rotulo = 'Conta'
  if (com.mesa_id) {
    const { data: mesa } = await sb.from('mesas').select('numero').eq('id', com.mesa_id).maybeSingle()
    if (mesa?.numero != null) rotulo = `Mesa ${mesa.numero}`
  }
  return { total, empresaNome, valorCobrar, rotulo }
}

// Motivo em português (Stone). O estorno/recusa de cartão a própria maquininha
// mostra; aqui só chega pedido cancelado ou que venceu.
function motivoStone(detalhe?: string | null): string {
  const d = String(detalhe ?? '').toLowerCase()
  if (d.includes('canceled_by_api')) return 'Cobrança cancelada pelo sistema.'
  if (d.includes('expired')) return `Ninguém pagou em ${MINUTOS_NA_STONE} minutos; tirei da maquininha.`
  if (d.includes('canceled')) return 'Cancelada na maquininha.'
  if (d.includes('failed')) return 'O pagamento não foi aprovado.'
  return detalhe ? `Não aprovado (${detalhe}).` : 'Não aprovado.'
}

// ── Criar a cobrança numa maquininha STONE (Connect 2.0) ─────────────────
// deno-lint-ignore no-explicit-any
async function criarNaStone(sb: SB, body: any, com: any, maq: any, aplicarTaxa: boolean) {
  const conta = await contaStone(sb, com.empresa_id)
  if (!conta) return json({ error: SEM_STONE }, 400)

  // Pedidos vencidos desta loja saem da maquininha antes (a Stone aceita no
  // máximo 30 abertos; se encher, a maquininha para de mostrar pedido novo).
  const { data: vencidas } = await sb.from('comanda_pix_cobrancas')
    .select('id, empresa_id, status, pedido_externo_id')
    .eq('empresa_id', com.empresa_id).eq('provedor', 'stone').eq('status', 'pendente')
    .lt('expira_em', new Date().toISOString()).limit(5)
  for (const v of vencidas ?? []) {
    const res = await conferirPedido(sb, conta.sk, v)
    if (res.status !== 'pendente') continue
    const f = await fecharPedido(conta.sk, v.pedido_externo_id, 'canceled')
    if (f.ok) await sb.from('comanda_pix_cobrancas').update({ status: 'expirado', status_detalhe: 'expired' }).eq('id', v.id).eq('status', 'pendente')
  }

  // A mesma mesa não pode ter duas cobranças abertas na Stone.
  const { data: dessaMesa } = await sb.from('comanda_pix_cobrancas')
    .select('id').eq('comanda_id', com.id).eq('provedor', 'stone').eq('status', 'pendente').limit(1).maybeSingle()
  if (dessaMesa) return json({ error: 'Esta mesa já está esperando o pagamento na maquininha. Cancele aquela antes de mandar de novo.' }, 409)

  // No modo Direto a maquininha abre a tela de pagamento sozinha: uma por vez.
  if (conta.fluxo === 'direto') {
    const { data: ocupada } = await sb.from('comanda_pix_cobrancas')
      .select('id').eq('maquininha_id', maq.id).eq('status', 'pendente').limit(1).maybeSingle()
    if (ocupada) return json({ error: `A maquininha ${maq.apelido ? `"${maq.apelido}" ` : ''}está ocupada com a cobrança de outra mesa. Espere terminar ou cancele aquela.` }, 409)
  }

  const q = await quantoCobrar(sb, body, com, aplicarTaxa)
  if ('erro' in q) return json({ error: q.erro }, 400)

  const cobrancaId = crypto.randomUUID()
  const tipo = body.tipo === 'debito' ? 'debit' : body.tipo === 'credito' ? 'credit' : body.tipo === 'pix' ? 'pix' : null
  if (conta.fluxo === 'direto' && !tipo) return json({ error: 'Escolha débito, crédito ou PIX antes de mandar pra maquininha.' }, 400)

  // Listado: a conta aparece na lista de TODAS as maquininhas Stone da loja, o
  // garçom não precisa saber em qual está. Direto: só na escolhida (uma por vez).
  let seriais: string | string[] = maq.terminal_id
  if (conta.fluxo !== 'direto') {
    const { data: todas } = await sb.from('maquininhas').select('terminal_id')
      .eq('empresa_id', com.empresa_id).eq('provedor', 'stone').eq('ativa', true)
    const lista = (todas ?? []).map((m: { terminal_id: string }) => m.terminal_id).filter(Boolean)
    if (lista.length) seriais = lista
  }

  const r = await criarPedido(conta.sk, {
    cobrancaId, valor: q.valorCobrar, rotulo: q.rotulo,
    descricao: `${q.rotulo} · ${q.empresaNome}`, serial: seriais, fluxo: conta.fluxo, tipo,
  })
  const orderId = String(r.body?.id ?? '')
  if (!r.ok || !orderId.startsWith('or_')) {
    console.error('[stone] criar:', r.status, JSON.stringify(r.body).slice(0, 500))
    return json({ error: erroLegivel(r.status, r.body) }, 400)
  }

  const expira = new Date(Date.now() + MINUTOS_NA_STONE * 60 * 1000)
  const parte = Number.isInteger(body?.parte) ? body.parte as number : null
  const { error: dbErr } = await sb.from('comanda_pix_cobrancas').insert({
    id: cobrancaId, empresa_id: com.empresa_id, comanda_id: com.id, valor: q.valorCobrar,
    aplicar_taxa: aplicarTaxa, cliente_id: body.cliente_id ?? com.cliente_id ?? null,
    canal: 'maquininha', provedor: 'stone', pedido_externo_id: orderId, maquininha_id: maq.id,
    criada_por: body.criada_por ?? null, parte, expira_em: expira.toISOString(),
  })
  if (dbErr) {
    // O pedido já está na maquininha e não ficou registrado: tira de lá,
    // senão o cliente paga uma conta que o sistema não conhece.
    console.error('[stone] DB error:', dbErr.message)
    await fecharPedido(conta.sk, orderId, 'canceled').catch(() => {})
    return json({ error: 'Não consegui registrar a cobrança. Tente de novo.' }, 500)
  }

  return json({
    cobranca_id: cobrancaId, canal: 'maquininha', provedor: 'stone', valor: q.valorCobrar, total: q.total,
    maquininha: maq.apelido || maq.terminal_id, expira_em: expira.toISOString(), fluxo: conta.fluxo,
  })
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS })

  try {
    const auth = req.headers.get('Authorization') ?? ''
    if (!auth) return json({ error: 'Faça login de novo.' }, 401)

    const body = await req.json().catch(() => ({}))
    const acao = String(body.acao ?? '')

    const sbUser = createClient(SUPABASE_URL, SUPABASE_ANON, { global: { headers: { Authorization: auth } } })
    const sb = createClient(SUPABASE_URL, SUPABASE_KEY)

    // ── STONE: conectar a conta (sk_ da Account da loja no Pagar.me) ────────
    if (acao === 'stone_conectar') {
      const eu = await quemChamou(sb, sbUser)
      if (!eu) return json({ error: 'Faça login de novo.' }, 401)
      if (!['admin', 'super_admin'].includes(eu.perfil)) return json({ error: 'Só o dono da loja conecta a Stone.' }, 403)
      const sk = String(body.secret_key ?? '').trim()
      const stonecode = String(body.stonecode ?? '').replace(/\D/g, '') || null
      const fluxo = body.fluxo === 'direto' ? 'direto' : 'listado'
      if (!/^sk_[A-Za-z0-9_]{10,}$/.test(sk)) return json({ error: 'A chave tem que começar com sk_ (Pagar.me → Desenvolvimento → Chaves → Chave secreta).' }, 400)

      // Confere a chave antes de guardar: lista 1 pedido da conta.
      const r = await fetch(`${STONE_API}/orders?size=1`, { headers: cabecalhos(sk, false) })
      if (r.status === 401 || r.status === 403) return json({ error: 'O Pagar.me não aceitou esta chave. Confira se copiou a chave SECRETA (sk_) inteira.' }, 400)
      if (!r.ok) {
        console.error('[stone] conferir chave:', r.status, (await r.text().catch(() => '')).slice(0, 300))
        return json({ error: `O Pagar.me não respondeu agora (${r.status}). Tente de novo.` }, 400)
      }
      const { error: e1 } = await sb.from('stone_contas').upsert({
        empresa_id: eu.empresaId, secret_key: sk, secret_env: null, stonecode, fluxo,
        updated_at: new Date().toISOString(),
      })
      if (e1) { console.error('[stone] salvar conta:', e1.message); return json({ error: 'Não consegui salvar. Tente de novo.' }, 500) }
      await sb.from('empresas').update({ stone_conectado: true }).eq('id', eu.empresaId)
      return json({ ok: true })
    }

    if (acao === 'stone_desconectar') {
      const eu = await quemChamou(sb, sbUser)
      if (!eu) return json({ error: 'Faça login de novo.' }, 401)
      if (!['admin', 'super_admin'].includes(eu.perfil)) return json({ error: 'Só o dono da loja desconecta a Stone.' }, 403)
      await sb.from('stone_contas').delete().eq('empresa_id', eu.empresaId)
      await sb.from('empresas').update({ stone_conectado: false }).eq('id', eu.empresaId)
      await sb.from('maquininhas').update({ ativa: false }).eq('empresa_id', eu.empresaId).eq('provedor', 'stone')
      return json({ ok: true })
    }

    // Lê só o que a tela pode ver da conta (nunca a chave).
    if (acao === 'stone_status') {
      const eu = await quemChamou(sb, sbUser)
      if (!eu) return json({ error: 'Faça login de novo.' }, 401)
      const { data: c } = await sb.from('stone_contas')
        .select('stonecode, fluxo, secret_key, secret_env, updated_at').eq('empresa_id', eu.empresaId).maybeSingle()
      if (!c) return json({ conectado: false })
      return json({
        conectado: true, stonecode: c.stonecode, fluxo: c.fluxo, atualizado_em: c.updated_at,
        chave_final: c.secret_key ? `…${String(c.secret_key).slice(-4)}` : (c.secret_env ? 'secret do servidor' : null),
      })
    }

    if (acao === 'stone_terminal') {
      const eu = await quemChamou(sb, sbUser)
      if (!eu) return json({ error: 'Faça login de novo.' }, 401)
      if (!['admin', 'super_admin'].includes(eu.perfil)) return json({ error: 'Só o dono da loja cadastra maquininha.' }, 403)
      const serial = String(body.serial ?? '').trim().toUpperCase().replace(/\s+/g, '')
      if (!/^[A-Z0-9-]{4,40}$/.test(serial)) return json({ error: 'Número de série inválido. Fica na etiqueta atrás da maquininha (S/N).' }, 400)
      const { data: ja } = await sb.from('maquininhas')
        .select('id, empresa_id').eq('provedor', 'stone').eq('terminal_id', serial).maybeSingle()
      if (ja && ja.empresa_id !== eu.empresaId) return json({ error: 'Esta maquininha já está cadastrada em outra loja. Fale com o suporte FWC.' }, 409)
      if (ja) {
        await sb.from('maquininhas').update({ ativa: true, apelido: body.apelido || undefined }).eq('id', ja.id)
      } else {
        const { error } = await sb.from('maquininhas').insert({
          empresa_id: eu.empresaId, provedor: 'stone', terminal_id: serial,
          apelido: String(body.apelido ?? '').trim().slice(0, 30) || null, modo: 'PDV', ativa: true,
        })
        if (error) return json({ error: 'Não consegui cadastrar. Tente de novo.' }, 500)
      }
      return json({ ok: true })
    }

    // ── Lista as maquininhas da conta MP da loja ────────────────────────────
    if (acao === 'terminais') {
      const eu = await quemChamou(sb, sbUser)
      if (!eu) return json({ error: 'Faça login de novo.' }, 401)
      const token = await tokenPoint(sb, eu.empresaId)
      if (!token) return json({ error: SEM_CONEXAO }, 400)

      const r = await fetch(`${MP_API}/terminals/v1/list?limit=50`, { headers: { Authorization: `Bearer ${token}` } })
      const out = await r.json().catch(() => ({}))
      if (!r.ok) {
        console.error('[point] terminais:', r.status, JSON.stringify(out))
        return json({ error: `O Mercado Pago não listou as maquininhas (${r.status}). ${out?.message ?? ''}`.trim() }, 400)
      }
      const lista = out?.data?.terminals ?? out?.terminals ?? []
      for (const t of lista) {
        const terminalId = String(t.id ?? '')
        if (!terminalId) continue
        const { data: ja } = await sb.from('maquininhas')
          .select('id, empresa_id').eq('provedor', 'mercadopago').eq('terminal_id', terminalId).maybeSingle()
        if (ja && ja.empresa_id !== eu.empresaId) {
          // A maquininha mudou de dono no MP (loja vendeu/emprestou): passa pra quem tem o token agora.
          await sb.from('maquininhas').update({ empresa_id: eu.empresaId, modo: t.operating_mode ?? null, ativa: true }).eq('id', ja.id)
        } else if (ja) {
          await sb.from('maquininhas').update({ modo: t.operating_mode ?? null }).eq('id', ja.id)
        } else {
          await sb.from('maquininhas').insert({
            empresa_id: eu.empresaId, provedor: 'mercadopago', terminal_id: terminalId,
            modo: t.operating_mode ?? null, ativa: true,
          })
        }
      }
      const { data: minhas } = await sb.from('maquininhas')
        .select('id, terminal_id, apelido, modo, ativa').eq('empresa_id', eu.empresaId).order('created_at')
      return json({ maquininhas: minhas ?? [], total_mp: lista.length })
    }

    // ── Liga o modo PDV (a maquininha passa a receber cobrança do sistema) ──
    if (acao === 'modo_pdv') {
      const eu = await quemChamou(sb, sbUser)
      if (!eu) return json({ error: 'Faça login de novo.' }, 401)
      if (!['admin', 'super_admin'].includes(eu.perfil)) return json({ error: 'Só o dono da loja muda o modo da maquininha.' }, 403)
      const { data: maq } = await sb.from('maquininhas')
        .select('id, terminal_id, provedor').eq('id', body.maquininha_id).eq('empresa_id', eu.empresaId).maybeSingle()
      if (!maq) return json({ error: 'Maquininha não encontrada.' }, 404)
      if (maq.provedor === 'stone') return json({ error: 'A maquininha Stone não tem modo PDV: ela já recebe do sistema.' }, 400)
      const token = await tokenPoint(sb, eu.empresaId)
      if (!token) return json({ error: SEM_CONEXAO }, 400)

      const modo = body.modo === 'STANDALONE' ? 'STANDALONE' : 'PDV'
      const r = await fetch(`${MP_API}/terminals/v1/setup`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ terminals: [{ id: maq.terminal_id, operating_mode: modo }] }),
      })
      const out = await r.json().catch(() => ({}))
      if (!r.ok) {
        console.error('[point] setup:', r.status, JSON.stringify(out))
        return json({ error: `O Mercado Pago não mudou o modo (${r.status}). ${out?.message ?? ''}`.trim() }, 400)
      }
      await sb.from('maquininhas').update({ modo }).eq('id', maq.id)
      return json({ ok: true, modo })
    }

    // ── Conferir: pergunta pro MP como está ─────────────────────────────────
    if (acao === 'conferir') {
      const { data: cob } = await sbUser.from('comanda_pix_cobrancas')
        .select('id, empresa_id, mp_order_id, status, canal, provedor, pedido_externo_id, conferido_em, expira_em, status_detalhe')
        .eq('id', body.cobranca_id).maybeSingle()
      if (!cob || cob.canal !== 'maquininha') return json({ error: 'Cobrança não encontrada.' }, 404)
      if (cob.status === 'pago') return json({ status: 'liquidado' })
      if (cob.status === 'cancelado' || cob.status === 'expirado') {
        return json({ status: cob.status, motivo: cob.provedor === 'stone' ? motivoStone(cob.status_detalhe) : motivoLegivel(cob.status_detalhe ?? '') })
      }
      if (cob.status !== 'pendente') return json({ status: cob.status })

      if (cob.provedor === 'stone') {
        // Quem dá a baixa é o webhook. Aqui é só o cinto de segurança: a Stone
        // limita consultas, então pergunto no máximo 1 vez por minuto por cobrança.
        const ultima = cob.conferido_em ? new Date(cob.conferido_em).getTime() : 0
        const venceu = cob.expira_em && new Date(cob.expira_em).getTime() < Date.now()
        if (!venceu && Date.now() - ultima < 60_000) return json({ status: 'pendente' })
        await sb.from('comanda_pix_cobrancas').update({ conferido_em: new Date().toISOString() }).eq('id', cob.id)
        const conta = await contaStone(sb, cob.empresa_id)
        if (!conta) return json({ error: SEM_STONE }, 400)
        const res = await conferirPedido(sb, conta.sk, cob)
        if (res.status === 'pendente' && venceu) {
          // Passou do tempo sem ninguém pagar: tira da maquininha (limite de 30 abertos).
          const f = await fecharPedido(conta.sk, cob.pedido_externo_id, 'canceled')
          if (f.ok) {
            await sb.from('comanda_pix_cobrancas').update({ status: 'expirado', status_detalhe: 'expired' })
              .eq('id', cob.id).eq('status', 'pendente')
            // Pode ter pago no último segundo: o webhook ainda dá baixa (stone_charge_paga
            // registra pagamento em pedido cancelado).
            return json({ status: 'expirado', motivo: motivoStone('expired') })
          }
        }
        return json({ status: res.status === 'pago' ? 'pago' : res.status, motivo: res.status === 'pendente' ? null : motivoStone(res.detalhe) })
      }

      const token = await tokenPoint(sb, cob.empresa_id)
      if (!token) return json({ error: SEM_CONEXAO }, 400)
      const { ok, order } = await lerOrder(token, cob.mp_order_id)
      if (!ok) return json({ status: 'pendente' })
      const res = await aplicarOrder(sb, cob, order)
      return json({ ...res, motivo: res.status === 'pendente' ? null : motivoLegivel(res.detalhe ?? '') })
    }

    // ── Cancelar: tira a cobrança da maquininha ─────────────────────────────
    if (acao === 'cancelar') {
      const { data: cob } = await sbUser.from('comanda_pix_cobrancas')
        .select('id, empresa_id, mp_order_id, status, canal, provedor, pedido_externo_id').eq('id', body.cobranca_id).maybeSingle()
      if (!cob || cob.canal !== 'maquininha') return json({ error: 'Cobrança não encontrada.' }, 404)
      if (cob.status === 'pago') return json({ status: 'pago' })
      if (cob.status !== 'pendente') return json({ status: cob.status })

      if (cob.provedor === 'stone') {
        const conta = await contaStone(sb, cob.empresa_id)
        if (!conta) return json({ error: SEM_STONE }, 400)
        // Antes de abortar, vê se já pagaram (o webhook pode estar atrasado).
        const antes = await conferirPedido(sb, conta.sk, cob)
        if (antes.status === 'pago') return json({ status: 'pago' })
        if (antes.status === 'cancelado') return json({ status: 'cancelado' })
        const f = await fecharPedido(conta.sk, cob.pedido_externo_id, 'canceled')
        if (!f.ok) {
          console.error('[stone] cancelar:', f.status, JSON.stringify(f.body).slice(0, 300))
          return json({ error: 'A Stone não deixou cancelar agora. Aperte o X vermelho na maquininha e tente de novo.' }, 400)
        }
        // Se pagaram no exato segundo, o webhook ainda registra o dinheiro.
        await sb.from('comanda_pix_cobrancas')
          .update({ status: 'cancelado', status_detalhe: 'canceled_by_api' })
          .eq('id', cob.id).eq('status', 'pendente')
        return json({ status: 'cancelado' })
      }

      const token = await tokenPoint(sb, cob.empresa_id)
      if (token) {
        const r = await fetch(`${MP_API}/v1/orders/${cob.mp_order_id}/cancel`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`, 'Content-Type': 'application/json',
            'X-Idempotency-Key': crypto.randomUUID(),
            // Sem isto o MP não cancela o que já apareceu na tela da maquininha.
            'x-allow-cancelable-status': 'at_terminal',
          },
        })
        if (!r.ok) {
          // Não deixou cancelar: pode ser que o cliente acabou de pagar. Pergunta
          // antes de dizer que cancelou — senão a mesa fica aberta com o dinheiro
          // já na conta da loja.
          const { ok, order } = await lerOrder(token, cob.mp_order_id)
          if (ok) {
            const res = await aplicarOrder(sb, cob, order)
            if (res.status !== 'pendente') return json(res)
          }
          const txt = await r.text().catch(() => '')
          console.error('[point] cancel:', r.status, txt)
          return json({ error: 'A maquininha não deixou cancelar agora. Cancele direto nela (botão vermelho) e tente de novo.' }, 400)
        }
      }
      await sb.from('comanda_pix_cobrancas')
        .update({ status: 'cancelado', status_detalhe: 'canceled_by_api' })
        .eq('id', cob.id).eq('status', 'pendente')
      return json({ status: 'cancelado' })
    }

    // ── Criar: manda a conta pra maquininha ─────────────────────────────────
    if (acao === 'criar') {
      const comandaId = String(body.comanda_id ?? '')
      if (!comandaId) return json({ error: 'Comanda não informada.' }, 400)
      const aplicarTaxa = body.aplicar_taxa !== false

      // A RLS decide se quem chamou enxerga esta comanda (e esta maquininha).
      const { data: com } = await sbUser.from('comandas')
        .select('id, empresa_id, status, cliente_id, mesa_id').eq('id', comandaId).maybeSingle()
      if (!com) return json({ error: 'Comanda não encontrada.' }, 404)
      if (!['aberta', 'aguardando_conferencia'].includes(com.status)) return json({ error: 'Esta conta já foi fechada.' }, 400)

      const { data: maq } = await sbUser.from('maquininhas')
        .select('id, terminal_id, apelido, ativa, modo, provedor').eq('id', body.maquininha_id).maybeSingle()
      if (!maq || !maq.ativa) return json({ error: 'Escolha uma maquininha ativa.' }, 400)

      if (maq.provedor === 'stone') {
        return await criarNaStone(sb, body, com, maq, aplicarTaxa)
      }

      const token = await tokenPoint(sb, com.empresa_id)
      if (!token) return json({ error: SEM_CONEXAO }, 400)

      // A maquininha só faz uma cobrança por vez.
      const { data: ocupada } = await sb.from('comanda_pix_cobrancas')
        .select('id, comanda_id, valor, status, mp_order_id').eq('maquininha_id', maq.id).eq('status', 'pendente').maybeSingle()
      if (ocupada) {
        // Pode ser uma cobrança que já morreu na máquina e o aviso não chegou: confere antes de recusar.
        const { ok, order } = await lerOrder(token, ocupada.mp_order_id)
        const ainda = ok ? (await aplicarOrder(sb, ocupada, order)).status : 'pendente'
        if (ainda === 'pendente') {
          return json({
            error: ocupada.comanda_id === comandaId
              ? 'Esta mesa já está esperando o pagamento nessa maquininha.'
              : `A maquininha ${maq.apelido ? `"${maq.apelido}" ` : ''}está ocupada com a cobrança de outra mesa. Espere terminar ou cancele aquela.`,
          }, 409)
        }
      }

      const q = await quantoCobrar(sb, body, com, aplicarTaxa)
      if ('erro' in q) return json({ error: q.erro }, 400)
      const { total, empresaNome, valorCobrar, rotulo } = q

      const cobrancaId = crypto.randomUUID()
      const tipo = body.tipo === 'debito' ? 'debit_card' : body.tipo === 'credito' ? 'credit_card' : null
      const orderBody: Record<string, unknown> = {
        type: 'point',
        external_reference: cobrancaId,
        expiration_time: `PT${MINUTOS_NA_MAQUININHA}M`,
        description: `${rotulo} · ${empresaNome}`.slice(0, 150),
        transactions: { payments: [{ amount: valorCobrar.toFixed(2) }] },
        config: {
          point: { terminal_id: maq.terminal_id, print_on_terminal: 'no_ticket' },
          ...(tipo ? { payment_method: { default_type: tipo } } : {}),
        },
      }

      const r = await fetch(`${MP_API}/v1/orders`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`, 'Content-Type': 'application/json',
          'X-Idempotency-Key': cobrancaId,
        },
        body: JSON.stringify(orderBody),
      })
      const order = await r.json().catch(() => ({}))
      if (!r.ok || !order?.id) {
        console.error('[point] criar:', r.status, JSON.stringify(order))
        const msg = JSON.stringify(order).toLowerCase()
        if (msg.includes('pdv') || msg.includes('operating_mode') || msg.includes('standalone')) {
          return json({ error: 'A maquininha não está no modo PDV. O dono liga em Loja → Pagamento → Maquininha.' }, 400)
        }
        if (msg.includes('terminal') && msg.includes('busy')) {
          return json({ error: 'A maquininha está ocupada. Termine ou cancele o que está na tela dela.' }, 409)
        }
        return json({ error: `O Mercado Pago recusou a cobrança (${r.status}). ${order?.message ?? order?.errors?.[0]?.message ?? ''}`.trim() }, 400)
      }

      const expira = new Date(Date.now() + MINUTOS_NA_MAQUININHA * 60 * 1000)
      const parte = Number.isInteger(body?.parte) ? body.parte as number : null
      const { error: dbErr } = await sb.from('comanda_pix_cobrancas').insert({
        id:            cobrancaId,
        empresa_id:    com.empresa_id,
        comanda_id:    comandaId,
        valor:         valorCobrar,
        aplicar_taxa:  aplicarTaxa,
        cliente_id:    body.cliente_id ?? com.cliente_id ?? null,
        canal:         'maquininha',
        mp_order_id:   String(order.id),
        maquininha_id: maq.id,
        criada_por:    body.criada_por ?? null,
        parte,
        expira_em:     expira.toISOString(),
      })
      if (dbErr) {
        // A cobrança já está na maquininha e não ficou registrada: tira de lá,
        // senão o cliente paga uma conta que o sistema não conhece.
        console.error('[point] DB error:', dbErr.message)
        await fetch(`${MP_API}/v1/orders/${order.id}/cancel`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'X-Idempotency-Key': crypto.randomUUID(), 'x-allow-cancelable-status': 'at_terminal' },
        }).catch(() => {})
        return json({ error: 'Não consegui registrar a cobrança. Tente de novo.' }, 500)
      }

      return json({
        cobranca_id: cobrancaId, canal: 'maquininha', valor: valorCobrar, total,
        maquininha: maq.apelido || maq.terminal_id, expira_em: expira.toISOString(),
      })
    }

    return json({ error: 'Ação inválida.' }, 400)
  } catch (e) {
    console.error('[point] inesperado:', e)
    return json({ error: String(e) }, 500)
  }
})
