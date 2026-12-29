// Conector Connect Stone 2.0 (mig 0477) — usado pelo comanda-maquininha e pelo
// stone-webhook. Mesmo papel do mpPoint.ts: as duas portas (o aviso do
// Pagar.me e o "conferir" da tela) têm que chegar à MESMA conclusão.
//
// API: Pagar.me v5 (https://api.pagar.me/core/v5), Basic Auth com a sk_ da
// Account da loja (usuário = sk_, senha vazia) + header ServiceRefererName
// (identifica a parceria FWC na Stone; vai em TODA chamada).
//
// Não tem sandbox: tudo roda em produção. Teste só com valor baixo, no cartão
// do Wilde, e estorna na maquininha depois.

// deno-lint-ignore no-explicit-any
type SB = any

export const STONE_API = 'https://api.pagar.me/core/v5'

// Não é segredo: é o "nome" da parceria FWC no Partner Hub (Setup > Desenvolvimento).
export const STONE_SERVICE_REFERER = Deno.env.get('STONE_SERVICE_REFERER_NAME') ?? '6ae3b38db44a47b208b50a14'

export type ContaStone = { sk: string; fluxo: 'listado' | 'direto'; stonecode: string | null }

// A chave da loja. Pode estar gravada na tabela ou num secret do Supabase.
export async function contaStone(sb: SB, empresaId: string): Promise<ContaStone | null> {
  const { data: c } = await sb.from('stone_contas')
    .select('secret_key, secret_env, fluxo, stonecode').eq('empresa_id', empresaId).maybeSingle()
  if (!c) return null
  const sk = c.secret_key || (c.secret_env ? Deno.env.get(c.secret_env) : '') || ''
  if (!sk) return null
  return { sk, fluxo: c.fluxo === 'direto' ? 'direto' : 'listado', stonecode: c.stonecode ?? null }
}

export function cabecalhos(sk: string, json = true): Record<string, string> {
  return {
    Authorization: 'Basic ' + btoa(`${sk}:`),
    ServiceRefererName: STONE_SERVICE_REFERER,
    Accept: 'application/json',
    ...(json ? { 'Content-Type': 'application/json' } : {}),
  }
}

async function chamar(sk: string, metodo: string, caminho: string, corpo?: unknown) {
  const r = await fetch(`${STONE_API}${caminho}`, {
    method: metodo,
    headers: cabecalhos(sk, corpo !== undefined),
    body: corpo !== undefined ? JSON.stringify(corpo) : undefined,
  })
  const txt = await r.text().catch(() => '')
  // deno-lint-ignore no-explicit-any
  let body: any = {}
  try { body = txt ? JSON.parse(txt) : {} } catch { body = { raw: txt.slice(0, 500) } }
  return { ok: r.ok, status: r.status, body }
}

// Cria o pedido que aparece na maquininha.
//   listado: o pedido entra na lista da maquininha; o garçom escolhe e pode
//            pagar valor diferente / em mais de um cartão.
//   direto:  a maquininha abre a tela de pagamento sozinha; valor sempre o
//            total; o tipo (débito/crédito/pix) é obrigatório.
export async function criarPedido(sk: string, p: {
  cobrancaId: string; valor: number; rotulo: string; descricao: string;
  serial: string | string[] | null; fluxo: 'listado' | 'direto'; tipo: 'debit' | 'credit' | 'pix' | null; parcelas?: number;
}) {
  const centavos = Math.round(p.valor * 100)
  // deno-lint-ignore no-explicit-any
  const poi: Record<string, any> = {
    visible: true,
    display_name: p.rotulo.slice(0, 30),
    print_order_receipt: false,
  }
  // Listado: a conta vai pra TODAS as maquininhas da loja (o garçom pega qualquer
  // uma e escolhe a mesa na lista). Direto: só a maquininha escolhida.
  const seriais = (Array.isArray(p.serial) ? p.serial : [p.serial]).filter(Boolean) as string[]
  if (seriais.length) poi.devices_serial_number = seriais
  if (p.fluxo === 'direto') {
    poi.payment_setup = {
      type: p.tipo ?? 'debit',
      installments: p.tipo === 'credit' ? Math.max(1, p.parcelas ?? 1) : 1,
      installment_type: 'merchant',
    }
  }
  return await chamar(sk, 'POST', '/orders', {
    code: p.cobrancaId.replace(/-/g, '').slice(0, 30),
    customer: { name: 'Cliente', email: 'cliente@fwcinter.com' },
    items: [{ amount: centavos, description: p.descricao.slice(0, 250), quantity: 1, code: 'CONTA' }],
    closed: false,
    poi_payment_settings: poi,
    metadata: { cobranca_id: p.cobrancaId, origem: 'fwc' },
  })
}

// Fecha (status 'paid') ou aborta (status 'canceled') o pedido.
// Fechar NÃO estorna nada: estorno é só pela maquininha.
export async function fecharPedido(sk: string, orderId: string, status: 'paid' | 'canceled' | 'failed') {
  return await chamar(sk, 'PATCH', `/orders/${orderId}/closed`, { status })
}

export async function lerPedido(sk: string, orderId: string) {
  return await chamar(sk, 'GET', `/orders/${orderId}`)
}

export async function lerCharge(sk: string, chargeId: string) {
  return await chamar(sk, 'GET', `/charges/${chargeId}`)
}

// Como o cliente pagou, no vocabulário do caixa (pix | debito | credito | cartao).
// deno-lint-ignore no-explicit-any
export function formaDaCharge(ch: any): string {
  const meta = ch?.metadata ?? {}
  const fonte = String(meta.account_funding_source ?? meta.accountFundingSource ?? '').toLowerCase()
  const metodo = String(ch?.payment_method ?? ch?.last_transaction?.transaction_type ?? '').toLowerCase()
  if (metodo.includes('pix') || fonte.includes('pix')) return 'pix'
  if (fonte.startsWith('debit') || fonte.startsWith('prepaid')) return 'debito'
  if (fonte.startsWith('credit')) return 'credito'
  if (metodo.includes('debit')) return 'debito'
  if (metodo.includes('credit')) return 'credito'
  return 'cartao'
}

// Uma charge que a API confirmou como paga → baixa no sistema (idempotente).
// Se o pedido já pode sair da maquininha, fecha ele no Pagar.me.
// deno-lint-ignore no-explicit-any
export async function aplicarChargePaga(sb: SB, sk: string, orderId: string, ch: any) {
  const valor = Number(ch?.paid_amount ?? ch?.amount ?? 0) / 100
  const { data: res, error } = await sb.rpc('stone_charge_paga', {
    p_order_id: orderId, p_charge_id: String(ch.id), p_valor: valor, p_forma: formaDaCharge(ch),
  })
  // Erro aqui = dinheiro aprovado e mesa que NÃO fechou. Tem que aparecer no log.
  if (error) { console.error('[stone] stone_charge_paga:', error.message); return { ok: false, erro: error.message } }
  if (res?.ok === false) console.error('[stone] stone_charge_paga recusou:', JSON.stringify(res))
  if (res?.fechar_pedido) {
    const f = await fecharPedido(sk, orderId, 'paid')
    // 400 aqui costuma ser "já fechado" — não é problema.
    if (!f.ok) console.warn('[stone] fechar pedido', orderId, f.status, JSON.stringify(f.body).slice(0, 300))
  }
  return { ok: true, res }
}

// "Conferir" de resiliência: lê o pedido e aplica toda charge paga que o
// webhook ainda não trouxe. A Stone pede pra NÃO usar isto como fluxo
// principal (tem limite de consultas): a tela só chama de minuto em minuto.
// Devolve o status no vocabulário da tela: pago | pendente | cancelado.
// deno-lint-ignore no-explicit-any
export async function conferirPedido(sb: SB, sk: string, cob: any): Promise<{ status: string; detalhe?: string }> {
  const r = await lerPedido(sk, cob.pedido_externo_id)
  if (!r.ok) return { status: 'pendente' }
  const order = r.body
  // deno-lint-ignore no-explicit-any
  const pagas = (order?.charges ?? []).filter((c: any) => String(c?.status) === 'paid')
  for (const ch of pagas) await aplicarChargePaga(sb, sk, cob.pedido_externo_id, ch)

  const { data: agora } = await sb.from('comanda_pix_cobrancas').select('status').eq('id', cob.id).maybeSingle()
  if (agora?.status === 'pago') return { status: 'pago' }

  const st = String(order?.status ?? '')
  if (order?.closed === true && (st === 'canceled' || st === 'failed')) {
    await sb.from('comanda_pix_cobrancas')
      .update({ status: 'cancelado', status_detalhe: st })
      .eq('id', cob.id).eq('status', 'pendente')
    return { status: 'cancelado', detalhe: st }
  }
  return { status: 'pendente', detalhe: st }
}

// Erro do Pagar.me em português pra quem está na mesa.
// deno-lint-ignore no-explicit-any
export function erroLegivel(status: number, body: any): string {
  if (status === 401 || status === 403) return 'A chave da Stone desta loja não foi aceita. O dono confere em Loja → Pagamento → Stone.'
  if (status === 422 || status === 400) {
    const errs = body?.errors ? JSON.stringify(body.errors) : (body?.message ?? '')
    return `A Stone recusou o pedido (${status}). ${String(errs).slice(0, 200)}`.trim()
  }
  if (status >= 500) return 'A Stone está fora do ar agora. Tente de novo em instantes ou receba de outro jeito.'
  return `A Stone recusou (${status}). ${body?.message ?? ''}`.trim()
}
