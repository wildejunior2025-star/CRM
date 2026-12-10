import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import { contaStone, lerCharge, aplicarChargePaga } from '../_shared/stoneConnect.ts'

// STONE-WEBHOOK (mig 0477) — o Pagar.me avisa aqui quando a maquininha Stone
// aprova (charge.paid) ou estorna (charge.refunded) um cartão.
//
// Publicada com --no-verify-jwt (o Pagar.me não manda JWT do Supabase).
// O aviso NÃO tem assinatura: qualquer um poderia mandar um "charge.paid"
// falso. Por isso nada é aplicado com os dados do aviso — o aviso só diz QUAL
// charge olhar, e a charge é lida de novo na API com a chave da loja.
//
// Respostas: 200 quando não há nada a fazer (inclusive venda avulsa feita
// direto na maquininha, sem pedido do sistema). 500 só quando o banco falhou
// numa baixa de verdade — aí o Pagar.me tenta de novo.

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!
const SUPABASE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!

const ok = (msg = 'ok') => new Response(msg, { status: 200 })

Deno.serve(async (req) => {
  if (req.method !== 'POST') return ok('stone-webhook')

  try {
    const ev = await req.json().catch(() => null)
    const tipo = String(ev?.type ?? '')
    const chargeId = String(ev?.data?.id ?? '')
    const orderId = String(ev?.data?.order?.id ?? '')
    console.log('[stone] aviso', tipo, chargeId, orderId)
    if (!chargeId.startsWith('ch_') || !orderId.startsWith('or_')) return ok('ignorado')
    if (tipo !== 'charge.paid' && tipo !== 'charge.refunded') return ok('ignorado')

    const sb = createClient(SUPABASE_URL, SUPABASE_KEY)

    // De que loja é este pedido? Só pedido criado pelo sistema tem cobrança.
    const { data: cob } = await sb.from('comanda_pix_cobrancas')
      .select('id, empresa_id').eq('pedido_externo_id', orderId).limit(1).maybeSingle()
    if (!cob) { console.log('[stone] pedido fora do sistema (venda avulsa?)', orderId); return ok('sem cobranca') }

    const conta = await contaStone(sb, cob.empresa_id)
    if (!conta) { console.error('[stone] loja sem chave:', cob.empresa_id); return ok('sem chave') }

    // Lê a charge de verdade na API.
    const r = await lerCharge(conta.sk, chargeId)
    if (!r.ok) {
      console.error('[stone] não li a charge', chargeId, r.status, JSON.stringify(r.body).slice(0, 300))
      // 404 = charge que não é desta conta (aviso falso ou de outra loja): ignora.
      return r.status === 404 ? ok('charge nao encontrada') : new Response('tenta de novo', { status: 500 })
    }
    const ch = r.body
    const orderDaCharge = String(ch?.order?.id ?? ch?.order_id ?? '')
    if (orderDaCharge && orderDaCharge !== orderId) {
      console.error('[stone] charge', chargeId, 'é do pedido', orderDaCharge, 'e não de', orderId)
      return ok('pedido nao confere')
    }
    const status = String(ch?.status ?? '')

    if (status === 'paid') {
      const res = await aplicarChargePaga(sb, conta.sk, orderId, ch)
      console.log('[stone] paga', chargeId, JSON.stringify(res))
      return res.ok ? ok() : new Response('erro no banco', { status: 500 })
    }

    if (['refunded', 'canceled'].includes(status) && tipo === 'charge.refunded') {
      const { data: res, error } = await sb.rpc('stone_charge_estornada', { p_charge_id: chargeId })
      if (error) { console.error('[stone] estorno:', error.message); return new Response('erro no banco', { status: 500 }) }
      console.log('[stone] estornada', chargeId, JSON.stringify(res))
      return ok()
    }

    console.log('[stone] charge', chargeId, 'com status', status, '— nada a fazer')
    return ok()
  } catch (e) {
    console.error('[stone] inesperado:', e)
    return new Response('erro', { status: 500 })
  }
})
