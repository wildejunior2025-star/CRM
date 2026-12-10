import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'

// ITAU-PIX-RECEBIDO (mig 0478) — o Itaú avisa que caiu um Pix na chave da loja.
//
// Caminho: Itaú → ponte (confere o certificado do Itaú) → aqui. O Itaú chama
// "{url cadastrada}/pix"; a URL cadastrada é https://itau[-homolog].fwcinter.com/pix-recebido.
// A ponte manda x-ponte-segredo e x-itau-ambiente. Publicada com --no-verify-jwt.
//
// Corpo (PDF Recebimentos Pix v2, cap. 7): { pix: [ { endToEndId, txid, valor, horario, ... } ] }
// Chega TODO Pix da chave, inclusive transferência comum (sem txid nosso): esses
// são ignorados. Só fecha mesa quando o txid é de uma cobrança Itaú do sistema e
// o valor cobre a cobrança. A conferência é idempotente (a RPC não paga 2 vezes).
//
// O Itaú quer resposta em até 5 s: respondemos 200 na hora e processamos em
// segundo plano. Se algo falhar aqui, o botão "conferir" da tela fecha depois.

const SUPABASE_URL  = Deno.env.get('SUPABASE_URL')!
const SUPABASE_KEY  = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
const PONTE_SEGREDO = Deno.env.get('ITAU_PONTE_SEGREDO') ?? ''

function mesmoSegredo(a: string, b: string): boolean {
  const ea = new TextEncoder().encode(a), eb = new TextEncoder().encode(b)
  if (ea.length !== eb.length || ea.length === 0) return false
  let d = 0
  for (let i = 0; i < ea.length; i++) d |= ea[i] ^ eb[i]
  return d === 0
}

type PixAviso = { endToEndId?: string; txid?: string; valor?: string; horario?: string }

async function processar(lista: PixAviso[], ambiente: string) {
  const sb = createClient(SUPABASE_URL, SUPABASE_KEY)
  for (const p of lista) {
    const txid = String(p?.txid ?? '')
    const e2e  = String(p?.endToEndId ?? '')
    const valor = Number(p?.valor ?? 0)
    if (!txid) { console.log('[itau-pix] Pix sem txid (transferência comum), ignorado', ambiente); continue }

    const { data: cob } = await sb.from('comanda_pix_cobrancas')
      .select('id, valor, status').eq('provedor', 'itau').eq('mp_payment_id', txid).maybeSingle()
    if (!cob) { console.log('[itau-pix] txid fora do sistema, ignorado', txid); continue }
    if (cob.status === 'pago') { console.log('[itau-pix] já estava pago', txid); continue }
    if (!(valor + 0.005 >= Number(cob.valor))) {
      console.error('[itau-pix] valor menor que a cobrança', txid, valor, cob.valor)
      await sb.from('comanda_pix_cobrancas').update({ status_detalhe: `valor_menor:${valor}` }).eq('id', cob.id)
      continue
    }
    if (e2e) await sb.from('comanda_pix_cobrancas').update({ status_detalhe: 'e2e:' + e2e }).eq('id', cob.id)
    const { data: res, error } = await sb.rpc('confirmar_pix_comanda', { p_mp_payment_id: txid })
    if (error) console.error('[itau-pix] confirmar_pix_comanda:', error.message)
    else console.log('[itau-pix] pago', ambiente, txid, JSON.stringify(res))
  }
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') return new Response(null, { status: 405 })
  if (!PONTE_SEGREDO || !mesmoSegredo(req.headers.get('x-ponte-segredo') ?? '', PONTE_SEGREDO)) {
    console.warn('[itau-pix] chamada sem a senha da ponte')
    return new Response(null, { status: 401 })
  }
  const ambiente = req.headers.get('x-itau-ambiente') ?? ''
  const corpo = await req.json().catch(() => null)
  const lista: PixAviso[] = Array.isArray(corpo?.pix) ? corpo.pix : []
  if (!lista.length) {
    return new Response(JSON.stringify({ codigo: '400', mensagem: 'Lista pix vazia.' }), { status: 400 })
  }

  const trabalho = processar(lista, ambiente).catch((e) => console.error('[itau-pix] falha:', (e as Error)?.message))
  // deno-lint-ignore no-explicit-any
  const rt = (globalThis as any).EdgeRuntime
  if (rt?.waitUntil) rt.waitUntil(trabalho)
  else await trabalho
  return new Response(null, { status: 200 })
})
