import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import { carregarExcecoes, comoFicaNoDia, hojeNaLoja } from '../_shared/respostaSemIA.ts'
import { PRAZO_PIX_MIN, prazoPixEmMinutos } from '../_shared/prazoPix.ts'

const MP_ACCESS_TOKEN   = Deno.env.get('MP_ACCESS_TOKEN')!
const MP_CLIENT_ID      = Deno.env.get('MP_CLIENT_ID') ?? '736904729861760'
const MP_CLIENT_SECRET  = Deno.env.get('MP_CLIENT_SECRET') ?? ''
const SUPABASE_URL      = Deno.env.get('SUPABASE_URL')!
const SUPABASE_KEY      = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
const WEBHOOK_URL       = `${SUPABASE_URL}/functions/v1/mercadopago-webhook`

// deno-lint-ignore no-explicit-any
type SB = any

const EVOLUTION_API_URL = (Deno.env.get('EVOLUTION_API_URL') ?? '').replace(/\/$/, '')
const EVOLUTION_API_KEY = Deno.env.get('EVOLUTION_API_KEY') ?? ''
const CLOUD_TOKEN       = Deno.env.get('WHATSAPP_CLOUD_TOKEN') ?? ''
const GRAPH_VERSION     = Deno.env.get('WHATSAPP_GRAPH_VERSION') ?? 'v21.0'

// O número recebe WhatsApp? Mesma regra do whatsapp-pedido-notify: 0800 e
// central de marketplace não são celular, e mandar pra eles só suja a caixa
// de entrada da loja com conversa que ninguém leu.
function recebeWhatsapp(phoneRaw: string): boolean {
  const d = String(phoneRaw ?? '').replace(/\D/g, '')
  const local = d.startsWith('55') ? d.slice(2) : d
  if (local.length !== 10 && local.length !== 11) return false
  if (local.startsWith('0')) return false
  const ddd = Number(local.slice(0, 2))
  return ddd >= 11 && ddd <= 99
}

/**
 * MANDA O COPIA E COLA NO WHATSAPP DO CLIENTE (01/12/2026, pedido do Wilde).
 *
 * O pedido nasce no catálogo online e o site já mostra QR + copia e cola. Só
 * que quem fecha a aba perde o código, e aí o pedido morre esperando um
 * pagamento que o cliente não tem mais como fazer. Mandar no zap resolve isso:
 * o código fica guardado na conversa dele.
 *
 * DUAS MENSAGENS, de propósito. No WhatsApp copiar é copiar a mensagem
 * INTEIRA — código misturado com texto não cola no app do banco. Então o
 * aviso vai numa, o código vai sozinho na outra.
 *
 * SÓ PRA LOJA COM MERCADO PAGO CONECTADO. É o que torna verdade a frase
 * "assim que pagar, confirma": o MP avisa a gente e o pedido entra sozinho.
 * Loja que só tem chave PIX fixa não tem quem confirme — prometer isso lá
 * seria mentira, e o cliente ficaria esperando um pedido que não anda.
 *
 * Nada aqui pode derrubar o pedido: o PIX já existe e o site já vai mostrar o
 * QR. Se o WhatsApp falhar, falhou — fica o log e o cliente paga pela tela.
 */
async function mandarPixNoWhatsapp(
  sb: SB, empresaId: string, telefone: string,
  numeroPedido: string | number | null, valor: number, copiaCola: string, minutos: number,
) {
  try {
    const { data: emp } = await sb.from('empresas')
      .select('mp_conectado').eq('id', empresaId).maybeSingle()
    if (!emp?.mp_conectado) return

    const { data: cfg } = await sb.from('whatsapp_config')
      .select('instance_name, cloud_phone_number_id, cloud_waba_id')
      .eq('empresa_id', empresaId).eq('ativo', true).maybeSingle()
    if (!cfg?.instance_name && !cfg?.cloud_phone_number_id) return

    const d = String(telefone ?? '').replace(/\D/g, '')
    const phone = d.startsWith('55') ? d : `55${d}`
    if (!recebeWhatsapp(phone)) return

    const reais = Number(valor).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })
    const aviso = [
      `💳 *Pagamento do pedido${numeroPedido ? ` #${numeroPedido}` : ''}*`,
      `Valor: *${reais}*`,
      '',
      'Copie o código da próxima mensagem e pague no *Pix Copia e Cola* do seu banco.',
      `Assim que o pagamento cair, seu pedido é confirmado automaticamente. ⏱️ Você tem ${minutos} minutos.`,
    ].join('\n')

    // Cloud SÓ com a conta completa (WABA). phone_number_id sozinho é número de
    // teste da Meta, que só fala com lista de permitidos.
    const usaCloud = !!(cfg.cloud_phone_number_id && cfg.cloud_waba_id)
    const enviar = async (texto: string): Promise<string | null> => {
      if (usaCloud) {
        const r = await fetch(
          `https://graph.facebook.com/${GRAPH_VERSION}/${cfg.cloud_phone_number_id}/messages`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${CLOUD_TOKEN}` },
            body: JSON.stringify({
              messaging_product: 'whatsapp', to: phone,
              type: 'text', text: { body: texto, preview_url: false },
            }),
          })
        return r.ok ? null : `cloud ${r.status}: ${(await r.text()).slice(0, 200)}`
      }
      const r = await fetch(`${EVOLUTION_API_URL}/message/sendText/${cfg.instance_name}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', apikey: EVOLUTION_API_KEY },
        body: JSON.stringify({ number: phone, text: texto }),
      })
      return r.ok ? null : `evolution ${r.status}: ${(await r.text()).slice(0, 200)}`
    }

    // SEM FILA e SEM espera entre as duas: isto não é disparo, é resposta ao
    // que o cliente acabou de fazer no site, e o relógio do prazo já está
    // correndo. Segurar o código pra "parecer humano" seria perder a venda.
    const phoneHist = phone.length === 13 ? phone.slice(0, 4) + phone.slice(5) : phone
    const gravar = (texto: string, erro: string | null) =>
      sb.from('whatsapp_conversas').insert({
        empresa_id: empresaId, phone: phoneHist, role: 'assistant',
        content: texto, falhou: !!erro, erro,
      })

    const erro1 = await enviar(aviso)
    await gravar(aviso, erro1)
    if (erro1) { console.error('[pix-zap] aviso nao saiu:', erro1); return }

    // O código sozinho. Só vai se o aviso chegou — código solto, sem explicação
    // nenhuma antes, parece golpe.
    const erro2 = await enviar(copiaCola)
    await gravar(copiaCola, erro2)
    if (erro2) console.error('[pix-zap] codigo nao saiu:', erro2)
    else console.log('[pix-zap] copia e cola enviado para', phone)
  } catch (e) {
    console.error('[pix-zap] quebrou:', String(e).slice(0, 200))
  }
}

// Renova o access_token da loja usando o refresh_token. Retorna o novo token ou null.
async function refreshSellerToken(sb: SB, empresaId: string, refreshToken: string): Promise<string | null> {
  const r = await fetch('https://api.mercadopago.com/oauth/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_id: MP_CLIENT_ID, client_secret: MP_CLIENT_SECRET,
      grant_type: 'refresh_token', refresh_token: refreshToken,
    }),
  })
  const tk = await r.json()
  if (!r.ok || !tk.access_token) { console.error('MP refresh error:', JSON.stringify(tk)); return null }
  const expiresAt = new Date(Date.now() + Number(tk.expires_in ?? 15552000) * 1000).toISOString()
  await sb.from('mercadopago_contas').update({
    access_token: tk.access_token,
    refresh_token: tk.refresh_token ?? refreshToken,
    expires_at: expiresAt, updated_at: new Date().toISOString(),
  }).eq('empresa_id', empresaId)
  return tk.access_token
}

// Decide qual token MP usar (o da loja, se conectou) e quanto de comissão cobrar.
async function resolverContaMp(sb: SB, empresaId: string, totalCobrar: number) {
  const { data: conta } = await sb.from('mercadopago_contas')
    .select('access_token, refresh_token, expires_at').eq('empresa_id', empresaId).maybeSingle()
  // Loja não conectou o MP dela → cai na conta central (comportamento antigo), sem comissão.
  if (!conta?.access_token) return { token: MP_ACCESS_TOKEN, applicationFee: 0 }

  let token = conta.access_token
  const expMs = conta.expires_at ? new Date(conta.expires_at).getTime() : 0
  if (expMs && expMs < Date.now() + 60_000 && conta.refresh_token) {
    token = (await refreshSellerToken(sb, empresaId, conta.refresh_token)) ?? token
  }

  // Comissão da plataforma (% do total), arredondada a centavos.
  const { data: cfg } = await sb.from('configuracoes_plataforma')
    .select('valor').eq('chave', 'comissao_pix_percent').maybeSingle()
  const pct = Number(cfg?.valor ?? 0)
  const applicationFee = pct > 0 ? Math.round(totalCobrar * pct) / 100 : 0
  return { token, applicationFee }
}

const CORS = {
  'Access-Control-Allow-Origin':  '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS })

  try {
    const body = await req.json()
    const { pedido } = body
    // pedido: { empresa_id, empresa_nome, cliente_id, cliente_nome, cliente_telefone,
    //           itens, total, subtotal, taxa_entrega, forma_pagamento, tipo_entrega,
    //           endereco_rua, endereco_numero, endereco_complemento, endereco_bairro,
    //           endereco_cidade, endereco_estado, endereco_cep, endereco_lat,
    //           endereco_lng, observacoes, troco_para, codigo_entrega, payer_email,
    //           pontos_usados }

    const supabaseSrv = createClient(SUPABASE_URL, SUPABASE_KEY)

    // ── Taxa de entrega: confere ANTES de cobrar ────────────────────────────
    // Quem calcula a taxa é o navegador do cliente, e navegador preso numa
    // versão velha já fechou entrega com taxa ZERO (Zebu, pedido #44 de
    // 20/09/2026: R$ 17 de comida, R$ 0 de entrega, PIX pago).
    //
    // O banco recusa isso no insert (mig 0277) — só que o insert acontece lá
    // embaixo, DEPOIS que o QR do Mercado Pago já existe. Sem esta conferência
    // aqui em cima, o pedido morreria no banco deixando uma cobrança órfã na
    // conta da loja. Aqui ele para antes de virar dinheiro.
    if (pedido.tipo_entrega === 'entrega') {
      const { data: taxaCerta } = await supabaseSrv.rpc('taxa_entrega_esperada', {
        p_empresa: pedido.empresa_id,
        p_bairro:  pedido.endereco_bairro ?? null,
        p_lat:     pedido.endereco_lat ?? null,
        p_lng:     pedido.endereco_lng ?? null,
        p_cidade:  pedido.endereco_cidade ?? null,
      })
      // Desconto no frete acima de um valor (mig 0470): o mínimo aceito cai.
      let esperada = Number(taxaCerta ?? 0)
      if (esperada > 0) {
        const { data: comDesconto, error: errDesconto } = await supabaseSrv.rpc('taxa_entrega_com_desconto', {
          p_empresa:  pedido.empresa_id,
          p_taxa:     esperada,
          p_subtotal: pedido.subtotal ?? 0,
          p_lat:      pedido.endereco_lat ?? null,
          p_lng:      pedido.endereco_lng ?? null,
        })
        if (!errDesconto && comDesconto != null) esperada = Number(comDesconto)
      }
      if (esperada > 0 && Number(pedido.taxa_entrega ?? 0) < esperada - 0.009) {
        return new Response(JSON.stringify({
          error: `A taxa de entrega deste endereço é R$ ${esperada.toFixed(2).replace('.', ',')}. `
               + 'Atualize a página e faça o pedido de novo.',
        }), { status: 400, headers: { ...CORS, 'Content-Type': 'application/json' } })
      }
    }

    // ── Encomenda (mig 0452): confere ANTES de cobrar ───────────────────────
    // Mesma razão da taxa acima: o banco também recusa no insert, mas o insert
    // vem DEPOIS do QR do Mercado Pago — recusar lá deixaria cobrança órfã.
    // Loja sem a chave "Vendo sob encomenda" volta NULL e nada muda. Falha da
    // consulta nunca trava o PIX de uma loja comum (o gatilho do banco segue
    // valendo como última trava).
    try {
      const partesEnc = Array.isArray(pedido.pagamentos) && pedido.pagamentos.length > 1
      const { data: msgEncomenda } = await supabaseSrv.rpc('encomenda_validar', {
        p_empresa:    pedido.empresa_id,
        p_itens:      pedido.itens ?? [],
        p_agendado:   pedido.agendado_para ?? null,
        p_total:      pedido.total ?? null,
        p_forma:      partesEnc ? 'dividido' : 'pix',
        p_pagamentos: partesEnc ? pedido.pagamentos : null,
      })
      if (msgEncomenda) {
        return new Response(JSON.stringify({ error: String(msgEncomenda) }), {
          status: 400, headers: { ...CORS, 'Content-Type': 'application/json' },
        })
      }
    } catch (e) {
      console.error('encomenda_validar:', e)
    }

    // ── Desconto por pontos (validado no servidor) ──────────────────────────
    // O cliente informa pontos_usados, mas quem manda é o saldo real + a config.
    // Garante que a cobrança do PIX e os pontos a debitar batem com o saldo.
    const baseTotal = Number(pedido.subtotal ?? 0) + Number(pedido.taxa_entrega ?? 0)
    let pontosUsados = Math.max(0, Math.floor(Number(pedido.pontos_usados ?? 0)))
    let desconto = 0
    if (pontosUsados > 0 && pedido.user_id) {
      const { data: cfgRows } = await supabaseSrv
        .from('configuracoes_plataforma')
        .select('chave, valor')
        .in('chave', ['valor_resgate_ponto', 'pontos_minimo_resgate'])
      const valPonto = Number(cfgRows?.find((c: { chave: string; valor: string }) => c.chave === 'valor_resgate_ponto')?.valor ?? 0.02)
      const minResg  = Number(cfgRows?.find((c: { chave: string; valor: string }) => c.chave === 'pontos_minimo_resgate')?.valor ?? 100)

      const { data: saldo } = await supabaseSrv
        .from('saldo_pontos').select('pontos').eq('profile_id', pedido.user_id).single()
      const disponivel = Number(saldo?.pontos ?? 0)

      // Não pode descontar mais que o saldo nem mais que o valor do pedido (deixa ao menos R$0,01)
      const maxPorValor = Math.floor((baseTotal - 0.01) / valPonto)
      pontosUsados = Math.min(pontosUsados, disponivel, Math.max(0, maxPorValor))
      if (pontosUsados < minResg) pontosUsados = 0
      desconto = Math.round(pontosUsados * valPonto * 100) / 100
    } else {
      pontosUsados = 0
    }
    // Sem desconto: mantém exatamente o total enviado (não muda nada p/ bot e pedidos normais).
    // Com desconto por pontos: recalcula a cobrança a partir do subtotal+taxa-desconto.
    // IMPORTANTE: sempre arredondar a 2 casas — o Mercado Pago rejeita (400 "Invalid
    // transaction_amount") qualquer valor com 3+ casas decimais (ex.: 20.001).
    const totalCobrar = Math.round(
      (pontosUsados > 0
        ? Math.max(0.01, baseTotal - desconto)
        : Number(pedido.total ?? baseTotal)) * 100
    ) / 100

    // Pagamento em duas formas (mig 0274): o QR cobra só a parte do PIX; o resto
    // é cobrado na entrega. O total do pedido continua o total inteiro — e o
    // banco confere que as partes fecham com ele.
    const partes = Array.isArray(pedido.pagamentos) && pedido.pagamentos.length > 1 ? pedido.pagamentos : null
    const partePix = partes ? partes.find((x: { forma: string }) => x.forma === 'pix') : null
    if (partes && !partePix) {
      return new Response(JSON.stringify({ error: 'Pagamento dividido sem parte no PIX.' }), {
        status: 400, headers: { ...CORS, 'Content-Type': 'application/json' },
      })
    }
    if (partes) { pontosUsados = 0; desconto = 0 }
    const totalPedido = partes ? Math.round(Number(pedido.total ?? baseTotal) * 100) / 100 : null
    const valorPix = partes ? Math.round(Number(partePix.valor) * 100) / 100 : null
    if (partes && !(valorPix! > 0 && valorPix! < totalPedido!)) {
      return new Response(JSON.stringify({ error: 'Valor da parte no PIX inválido.' }), {
        status: 400, headers: { ...CORS, 'Content-Type': 'application/json' },
      })
    }
    const valorQr = partes ? valorPix! : totalCobrar

    // MP exige mínimo 30 min para PIX — quem cancela no prazo é a gente (pix_expira_em: 27 min, ou 7 perto de fechar)
    const expiration = new Date(Date.now() + 30 * 60 * 1000).toISOString()

    // Token da loja (marketplace) + comissão da plataforma. Fallback: conta central.
    const { token: mpToken, applicationFee } = await resolverContaMp(supabaseSrv, pedido.empresa_id, valorQr)

    // O Mercado Pago rejeita (400 "payer.email must be a valid email") qualquer e-mail
    // fora do formato. Se o e-mail do cliente vier vazio/inválido (ex.: telefone em branco
    // gerando "@wpp.vendamais.app"), usa um e-mail genérico válido — o PIX não depende dele.
    const emailInformado = String(pedido.payer_email ?? '').trim()
    const emailValido = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailInformado)
    const payerEmail = emailValido ? emailInformado : 'cliente@vendamais.app'

    const primeiroNome = (String(pedido.cliente_nome ?? '').trim().split(/\s+/)[0]) || 'Cliente'
    const sobrenome = (String(pedido.cliente_nome ?? '').trim().split(/\s+/).slice(1).join(' ')) || 'Cliente'

    const paymentBody: Record<string, unknown> = {
      transaction_amount: valorQr,
      description:        `Pedido ${pedido.empresa_nome ?? 'FWC Inter'}`,
      payment_method_id:  'pix',
      date_of_expiration: expiration,
      payer: {
        email:      payerEmail,
        first_name: primeiroNome,
        last_name:  sobrenome,
      },
      notification_url: WEBHOOK_URL,
    }
    // A comissão (application_fee) só vale com token obtido via OAuth (loja conectada).
    if (applicationFee > 0) paymentBody.application_fee = applicationFee

    const mpRes = await fetch('https://api.mercadopago.com/v1/payments', {
      method: 'POST',
      headers: {
        'Authorization':    `Bearer ${mpToken}`,
        'Content-Type':     'application/json',
        'X-Idempotency-Key': crypto.randomUUID(),
      },
      body: JSON.stringify(paymentBody),
    })

    const mpData = await mpRes.json()

    if (!mpRes.ok) {
      console.error('MP error:', JSON.stringify(mpData))
      return new Response(JSON.stringify({ error: mpData.message ?? 'Erro Mercado Pago' }), {
        status: 400, headers: { ...CORS, 'Content-Type': 'application/json' },
      })
    }

    const { id: mp_payment_id, point_of_interaction } = mpData
    const { qr_code, qr_code_base64 } = point_of_interaction.transaction_data

    // Insere pedido no banco com status aguardando_pagamento
    const supabase = supabaseSrv
    // Prazo que vale pro cliente: é o que as telas contam e o cron cancela.
    let minutosPrazo = PRAZO_PIX_MIN
    // Pedido agendado não depende de a loja estar fechando agora.
    if (!pedido.agendado_para) {
      try {
        const { data: loja } = await supabase.from('empresas')
          .select('horarios_funcionamento, feriados_fecha, horario_abertura, horario_fechamento')
          .eq('id', pedido.empresa_id).maybeSingle()
        if (loja) {
          const excecoes = await carregarExcecoes(supabase, String(pedido.empresa_id))
          const dia = comoFicaNoDia(hojeNaLoja(), loja, excecoes)
          let periodos = dia.periodos
          if (!periodos.length && loja.horario_abertura && loja.horario_fechamento) {
            periodos = [{ i: String(loja.horario_abertura), f: String(loja.horario_fechamento) }]
          }
          const hm = new Intl.DateTimeFormat('en-GB', { timeZone: 'America/Fortaleza', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date())
          const [h, m] = hm.split(':').map(Number)
          minutosPrazo = prazoPixEmMinutos(h * 60 + m, dia.aberto, periodos)
        }
      } catch (e) { console.error('[pix] prazo:', String(e).slice(0, 200)) }
    }
    const pixExpira = new Date(Date.now() + minutosPrazo * 60 * 1000).toISOString()

    const { data: order, error: dbErr } = await supabase
      .from('pedidos_delivery')
      .insert({
        empresa_id:            pedido.empresa_id,
        user_id:               pedido.user_id ?? null,
        cliente_id:            pedido.cliente_id ?? null,
        cliente_nome:          pedido.cliente_nome,
        cliente_telefone:      pedido.cliente_telefone,
        itens:                 pedido.itens,
        total:                 partes ? totalPedido : totalCobrar,
        subtotal:              pedido.subtotal,
        taxa_entrega:          pedido.taxa_entrega,
        frete_desconto:        Number(pedido.frete_desconto ?? 0) || 0,
        desconto:              desconto,
        pontos_usados:         pontosUsados,
        forma_pagamento:       partes ? 'dividido' : 'pix',
        pagamentos:            partes,
        acrescimo:             Number(pedido.acrescimo ?? 0) || 0,
        pix_status:            'pendente',
        pix_copia_cola:        qr_code,
        pix_qrcode:            qr_code_base64,
        tipo_entrega:          pedido.tipo_entrega,
        endereco_rua:          pedido.endereco_rua,
        endereco_numero:       pedido.endereco_numero,
        endereco_complemento:  pedido.endereco_complemento,
        endereco_bairro:       pedido.endereco_bairro,
        endereco_cidade:       pedido.endereco_cidade,
        // Estes 4 vinham no payload mas não eram repassados: pedido PIX nascia sem
        // estado/CEP e sem COORDENADA (o de dinheiro/cartão salvava tudo). Sem a
        // coordenada a rota do motoqueiro depende do Maps adivinhar o texto.
        endereco_estado:       pedido.endereco_estado ?? null,
        endereco_cep:          pedido.endereco_cep ?? null,
        endereco_lat:          pedido.endereco_lat ?? null,
        endereco_lng:          pedido.endereco_lng ?? null,
        observacoes:           pedido.observacoes ?? null,
        // CPF/CNPJ que o cliente pediu na nota (mig 0480). Número torto vira nulo
        // pra nunca travar um PIX por causa da nota.
        documento_nota:        /^(\d{11}|\d{14})$/.test(String(pedido.documento_nota ?? "")) ? String(pedido.documento_nota) : null,
        // Pedido agendado (mig 0222): o PIX é pago agora, a comida sai na hora
        // combinada. Sem isso o agendamento se perdia justamente em quem já pagou.
        agendado_para:         pedido.agendado_para ?? null,
        agendado_ate:          pedido.agendado_ate ?? null,
        troco_para:            pedido.troco_para ?? null,
        codigo_entrega:        pedido.codigo_entrega,
        status:                'aguardando_pagamento',
        mp_payment_id:         String(mp_payment_id),
        mp_payment_status:     'pending',
        pix_expira_em:         pixExpira,
        aguardando_desde:      null,
      })
      .select('id, numero_pedido')
      .single()

    if (dbErr) {
      console.error('DB error:', dbErr.message)
      return new Response(JSON.stringify({ error: dbErr.message }), {
        status: 500, headers: { ...CORS, 'Content-Type': 'application/json' },
      })
    }

    // O copia e cola também vai pro WhatsApp do cliente. Depois do pedido
    // gravado (sem pedido não há o que pagar) e FORA do caminho da resposta: o
    // site precisa mostrar o QR na hora, não esperar o WhatsApp.
    const minutosPix = Math.max(1, Math.round((new Date(pixExpira).getTime() - Date.now()) / 60000))
    const zap = mandarPixNoWhatsapp(
      supabase, String(pedido.empresa_id), String(pedido.cliente_telefone ?? ''),
      order.numero_pedido, valorQr, qr_code, minutosPix,
    )
    try { (globalThis as any).EdgeRuntime?.waitUntil?.(zap) } catch { /* sem waitUntil, segue */ }

    return new Response(
      JSON.stringify({ order_id: order.id, numero_pedido: order.numero_pedido, qr_code, qr_code_base64, mp_payment_id, expires_at: pixExpira }),
      { headers: { ...CORS, 'Content-Type': 'application/json' } }
    )
  } catch (e) {
    console.error('Unexpected error:', e)
    return new Response(JSON.stringify({ error: String(e) }), {
      status: 500, headers: { ...CORS, 'Content-Type': 'application/json' },
    })
  }
})
