import { serve } from "https://deno.land/std@0.168.0/http/server.ts"
import { createClient } from "https://esm.sh/@supabase/supabase-js@2"

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
}

const CLOUD_TOKEN   = Deno.env.get("WHATSAPP_CLOUD_TOKEN") ?? ""   // Meta Cloud API
const GRAPH_VERSION = Deno.env.get("WHATSAPP_GRAPH_VERSION") ?? "v21.0"

// Número bloqueado de vez (pedido do dono da FWC): linha em whatsapp_bot_pausado
// com motivo "BLOQUEIO TOTAL...". Nenhuma mensagem sai pra ele, nem a pedido dele.
async function numeroBloqueado(sb: any, empresaId: string, phone: string): Promise<boolean> {
  try {
    const chave = String(phone ?? "").replace(/\D/g, "").slice(-8)
    if (chave.length < 8) return false
    const { data } = await sb.from("whatsapp_bot_pausado").select("phone")
      .eq("empresa_id", empresaId).ilike("motivo", "BLOQUEIO TOTAL%").like("phone", `%${chave}`).limit(1)
    return (data ?? []).length > 0
  } catch { return false }
}

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders })
  }

  // URL e chave global vêm de variáveis de ambiente (configuradas pelo super_admin)
  const apiBase = (Deno.env.get("EVOLUTION_API_URL") ?? "").replace(/\/$/, "")
  const apiKey  = Deno.env.get("EVOLUTION_API_KEY") ?? ""

  if (!apiBase || !apiKey) {
    return new Response(
      JSON.stringify({ error: "Evolution API não configurada. Contate o suporte." }),
      { status: 503, headers: { ...corsHeaders, "Content-Type": "application/json" } }
    )
  }

  try {
    const authHeader = req.headers.get("Authorization")
    if (!authHeader) {
      return new Response(JSON.stringify({ error: "Não autorizado" }), {
        status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" }
      })
    }

    const supabaseUser = createClient(
      Deno.env.get("SUPABASE_URL") ?? "",
      Deno.env.get("SUPABASE_ANON_KEY") ?? "",
      { global: { headers: { Authorization: authHeader } } }
    )

    const { data: { user }, error: authError } = await supabaseUser.auth.getUser()
    if (authError || !user) {
      return new Response(JSON.stringify({ error: "Não autorizado" }), {
        status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" }
      })
    }

    const body = await req.json()
    const { phone, message, empresa_id } = body

    if (!phone || !message) {
      return new Response(JSON.stringify({ error: "phone e message são obrigatórios" }), {
        status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" }
      })
    }

    let targetEmpresaId = empresa_id

    if (!targetEmpresaId) {
      const { data: profile } = await supabaseUser
        .from("profiles")
        .select("empresa_id")
        .eq("id", user.id)
        .single()
      targetEmpresaId = profile?.empresa_id
    }

    if (!targetEmpresaId) {
      return new Response(JSON.stringify({ error: "Empresa não identificada" }), {
        status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" }
      })
    }

    const supabaseAdmin = createClient(
      Deno.env.get("SUPABASE_URL") ?? "",
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? ""
    )

    const { data: config } = await supabaseAdmin
      .from("whatsapp_config")
      .select("instance_name, ativo, cloud_phone_number_id")
      .eq("empresa_id", targetEmpresaId)
      .eq("ativo", true)
      .single()

    if (!config) {
      return new Response(JSON.stringify({ error: "WhatsApp não configurado para esta empresa" }), {
        status: 404, headers: { ...corsHeaders, "Content-Type": "application/json" }
      })
    }

    // NÃO COBRA CRÉDITO, e nem exige saldo.
    //
    // Aqui quem escreveu foi a LOJA, pra um cliente dela, e isso sai pela
    // Evolution — servidor nosso, custo zero. Cobrar por isso era vender o que
    // já era de graça, e era o que fazia o lojista desconfiar do extrato
    // inteiro quando ia conferir (Agv, 29/10/2026). O disparo em massa, que é
    // o caso em que o volume importa, nem passa por aqui: tem fila própria.
    //
    // Antes disto, o crédito saía ANTES do envio — antes até de conferir se o
    // número era válido. Tinha devolução em alguns erros, mas dois caminhos
    // não devolviam: número inválido (que nem chegava a tentar enviar) e o
    // `catch` do fim, quando a rede cai no meio. Loja pagava por mensagem que
    // nunca saiu.

    // instance_name salvo no banco; fallback para nome padrão SaaS
    const instanceName = config.instance_name || `empresa_${targetEmpresaId}`

    if (await numeroBloqueado(supabaseAdmin, String(targetEmpresaId), phone)) {
      return new Response(JSON.stringify({ ok: true, ignorado: "numero bloqueado" }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" }
      })
    }

    // Sanitiza telefone: remove não-dígitos e garante DDI 55 (Brasil)
    let cleanPhone = phone.replace(/\D/g, "")
    if (!cleanPhone.startsWith("55")) cleanPhone = "55" + cleanPhone
    if (cleanPhone.length < 12 || cleanPhone.length > 13) {
      return new Response(JSON.stringify({ error: "Número de telefone inválido: " + phone }), {
        status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" }
      })
    }

    let cloudMsgId: string | null = null   // wamid, pra tela acompanhar a entrega

    // A loja pode estar em dois canos: Cloud API da Meta (quem tem
    // cloud_phone_number_id) ou Evolution (o antigo). Sem esta bifurcação, loja
    // migrada pro Cloud caía na Evolution, que não conhece a instância "cloud_*"
    // — foi o que aconteceu com a Estação em 09/08/2026.
    if (config.cloud_phone_number_id) {
      const cloudRes = await fetch(
        `https://graph.facebook.com/${GRAPH_VERSION}/${config.cloud_phone_number_id}/messages`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json", "Authorization": `Bearer ${CLOUD_TOKEN}` },
          body: JSON.stringify({
            messaging_product: "whatsapp", recipient_type: "individual",
            to: cleanPhone, type: "text", text: { body: message, preview_url: true },
          }),
        }
      )
      if (cloudRes.ok) {
        // A Meta responde 200 = "aceitei", não "entregou". Guarda o wamid e o
        // wa_id (o número que ELA resolveu — no RN o WhatsApp usa sem o 9, então
        // se o cadastro tiver o 9 é aqui que a diferença aparece). O resultado de
        // verdade chega depois, no whatsapp-webhook.
        const okJson = await cloudRes.json().catch(() => null)
        cloudMsgId = okJson?.messages?.[0]?.id ?? null
        await supabaseAdmin.from("whatsapp_envios").insert({
          empresa_id: targetEmpresaId,
          message_id: cloudMsgId,
          telefone:   cleanPhone,
          wa_id:      okJson?.contacts?.[0]?.wa_id ?? null,
          assunto:    body.assunto ?? null,
        })
      }

      if (!cloudRes.ok) {
        const errJson = await cloudRes.json().catch(() => null)
        const code = errJson?.error?.code
        // 131047 / 131026: a Meta só deixa mandar texto livre pra quem falou com a
        // loja nas últimas 24h. Fora disso só com template aprovado — então aqui a
        // saída é o envio manual, e o motivo tem que chegar claro na tela.
        const msg = code === 131047 || code === 131026
          ? "Esse cliente não fala com a loja no WhatsApp há mais de 24h — a Meta não deixa mandar mensagem nova pra ele."
          : `WhatsApp da Meta: ${errJson?.error?.message ?? await cloudRes.text()}`
        return new Response(JSON.stringify({ error: msg, code }), {
          status: 502, headers: { ...corsHeaders, "Content-Type": "application/json" }
        })
      }
    } else {
      const evoRes = await fetch(`${apiBase}/message/sendText/${instanceName}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "apikey": apiKey,
        },
        body: JSON.stringify({ number: cleanPhone, text: message }),
      })

      if (!evoRes.ok) {
        const errText = await evoRes.text()
        return new Response(JSON.stringify({ error: `Evolution API: ${errText}` }), {
          status: 502, headers: { ...corsHeaders, "Content-Type": "application/json" }
        })
      }
    }

    return new Response(JSON.stringify({ ok: true, message_id: cloudMsgId }), {
      headers: { ...corsHeaders, "Content-Type": "application/json" }
    })
  } catch (err) {
    return new Response(JSON.stringify({ error: String(err) }), {
      status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" }
    })
  }
})
