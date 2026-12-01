import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'

// PIX do cardápio que passou do prazo (pix_expira_em): cancela o pedido E o
// código no Mercado Pago, pra ninguém conseguir pagar depois. O MP não deixa
// criar o PIX com menos de 30 min de validade, então quem mata é a gente.
// Chamada pelo cron de minuto em minuto (mig 0469). Pode chamar à vontade: só
// mexe no que já venceu.

const MP_ACCESS_TOKEN = Deno.env.get('MP_ACCESS_TOKEN')!
const SUPABASE_URL    = Deno.env.get('SUPABASE_URL')!
const SUPABASE_KEY    = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!

Deno.serve(async () => {
  const sb = createClient(SUPABASE_URL, SUPABASE_KEY)

  // 1) Primeiro o pedido, depois o MP: assim o aviso de "cancelled" que o MP
  //    manda de volta já encontra o pedido cancelado e não fala com o cliente.
  const { error: erroVencidos } = await sb.from('pedidos_delivery')
    .update({ status: 'cancelado', motivo_cancelamento: 'PIX expirado — tempo limite atingido' })
    .eq('status', 'aguardando_pagamento')
    .lt('pix_expira_em', new Date().toISOString())
  if (erroVencidos) console.error('[pix-expirar] pedidos:', erroVencidos.message)

  // 2) Código ainda vivo no MP de pedido já cancelado (por prazo, por desistência
  //    do cliente ou pelo cron antigo do banco).
  const { data: vivos } = await sb.from('pedidos_delivery')
    .select('id, empresa_id, mp_payment_id')
    .eq('status', 'cancelado')
    .eq('mp_payment_status', 'pending')
    .not('mp_payment_id', 'is', null)
    .not('pix_expira_em', 'is', null)
    .gt('created_at', new Date(Date.now() - 40 * 60 * 1000).toISOString())
    .limit(30)

  let cancelados = 0
  for (const p of vivos ?? []) {
    // O pagamento é da conta da LOJA; sem conta conectada, da central.
    const { data: conta } = await sb.from('mercadopago_contas')
      .select('access_token').eq('empresa_id', p.empresa_id).maybeSingle()
    const r = await fetch(`https://api.mercadopago.com/v1/payments/${p.mp_payment_id}`, {
      method: 'PUT',
      headers: {
        'Authorization': `Bearer ${conta?.access_token || MP_ACCESS_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ status: 'cancelled' }),
    })
    if (!r.ok) {
      // Se o cliente pagou em cima da hora o MP recusa, e o webhook estorna.
      console.error('[pix-expirar] MP', p.mp_payment_id, r.status, await r.text())
      continue
    }
    await sb.from('pedidos_delivery')
      .update({ mp_payment_status: 'cancelled' })
      .eq('id', p.id).eq('mp_payment_status', 'pending')
    cancelados++
  }

  return new Response(JSON.stringify({ ok: true, cancelados }), {
    headers: { 'Content-Type': 'application/json' },
  })
})
