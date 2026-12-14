import { createClient } from "https://esm.sh/@supabase/supabase-js@2"

// =====================================================================
// nfce-auto  —  emite a NFC-e sozinha, pras lojas que ligaram (27/10/2026)
// ---------------------------------------------------------------------
// Roda de minuto em minuto (cron). Pra cada loja com `nfce_auto` ligado:
//   1. acha vendas ja FECHADAS (comanda fechada, pedido entregue, balcao pronto)
//      depois do momento em que a loja ligou, ha mais de `nfce_auto_espera_min`
//      minutos (tempo de corrigir forma de pagamento errada);
//   2. so as de forma de pagamento marcada na loja (cartao, pix, dinheiro, vale);
//   3. que ainda nao tem nota autorizada/processando;
//   4. e chama a MESMA emissao do botao manual (emitir-nfce), que ja nao duplica.
//
// Falha nunca trava venda: tenta de novo com intervalo crescente e, na 4a vez,
// desiste e avisa o WhatsApp do dono da FWC (nao a loja: ela nao resolve).
// Chamada pelo cron; nao usa login (deploy com --no-verify-jwt).
// =====================================================================

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? ""
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? ""
const EVOLUTION_API_URL = (Deno.env.get("EVOLUTION_API_URL") ?? "").replace(/\/$/, "")
const EVOLUTION_API_KEY = Deno.env.get("EVOLUTION_API_KEY") ?? ""

const MAX_POR_RODADA = 10
const MAX_TENTATIVAS = 4
// Só olha venda dos últimos 3 dias: o que ficou pra trás a loja emite à mão.
const JANELA_HORAS = 72

// Lê a consulta inteira, em páginas. Um `limit` aqui deixa a venda nova de fora.
async function todas(consulta: () => any): Promise<any[]> {
  const tudo: any[] = []
  for (let de = 0; ; de += 1000) {
    const { data, error } = await consulta().order("id").range(de, de + 999)
    if (error) throw new Error(error.message)
    tudo.push(...(data ?? []))
    if ((data ?? []).length < 1000) return tudo
  }
}

// `.in()` com muitos ids estoura o tamanho da URL: vai em blocos.
function blocos<T>(lista: T[], n = 100): T[][] {
  const r: T[][] = []
  for (let i = 0; i < lista.length; i += n) r.push(lista.slice(i, i + n))
  return r
}

const GRUPOS: Record<string, string[]> = {
  // Crédito e débito se marcam separados (a Agv quis testar só com crédito).
  // "cartao" fica como atalho dos dois, pra quem salvou antes da separação.
  credito: ["credito"],
  debito: ["debito"],
  cartao: ["credito", "debito", "cartao"],
  pix: ["pix", "pix_entrega", "online"],
  dinheiro: ["dinheiro"],
  vale: ["vale", "pluxee", "alelo", "vr", "ticket"],
}

// Todas as partes do pagamento precisam estar nos grupos marcados. Fiado, vazio
// e "outro" nunca emitem sozinhos.
function formasPermitidas(venda: any, marcados: string[]): boolean {
  const ok = new Set(marcados.flatMap((g) => GRUPOS[g] ?? []))
  const partes: string[] =
    Array.isArray(venda.pagamentos) && venda.pagamentos.length > 0
      ? venda.pagamentos.map((p: any) => String(p?.forma ?? "").toLowerCase())
      : [String(venda.forma_pagamento ?? "").toLowerCase()]
  return partes.length > 0 && partes.every((f) => ok.has(f))
}

async function avisarDono(sb: any, texto: string) {
  try {
    if (!EVOLUTION_API_URL || !EVOLUTION_API_KEY) { console.warn("[nfce-auto] sem Evolution:", texto); return }
    const { data: cfg } = await sb.from("config_global").select("chave, valor").in("chave", ["aviso_fwc_destino", "admin_sender_instance"])
    const v = (k: string) => String((cfg ?? []).find((c: any) => c.chave === k)?.valor ?? "")
    const numero = v("aviso_fwc_destino").replace(/\D/g, "")
    const instancia = v("admin_sender_instance").trim() || "crmadmin"
    if (!numero) return
    await fetch(`${EVOLUTION_API_URL}/message/sendText/${instancia}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", apikey: EVOLUTION_API_KEY },
      body: JSON.stringify({ number: numero, text: texto }),
    })
  } catch (e) { console.error("[nfce-auto] aviso falhou:", e) }
}

Deno.serve(async (req) => {
  const sb = createClient(SUPABASE_URL, SERVICE_KEY)
  const resumo: Record<string, unknown>[] = []
  let emitidas = 0

  // ENSAIO: { dry: true, empresa_id, formas: ["credito"], horas: 24 } lista o que o robô
  // EMITIRIA nas últimas `horas`, com as formas dadas, sem emitir nem gravar nada e
  // mesmo que a loja ainda não tenha ligado o automático. Pra conferir a regra com
  // vendas reais antes de ligar de verdade.
  let corpo: any = {}
  try { corpo = await req.json() } catch { corpo = {} }
  const ensaio = corpo?.dry === true && !!corpo?.empresa_id

  try {
    let lojas: any[] | null
    if (ensaio) {
      const { data } = await sb.from("empresa_fiscal")
        .select("empresa_id, nfce_auto_formas, nfce_auto_espera_min, nfce_auto_desde, empresas(nome)")
        .eq("empresa_id", corpo.empresa_id)
      lojas = (data ?? []).map((l: any) => ({
        ...l,
        nfce_auto_formas: Array.isArray(corpo.formas) ? corpo.formas : l.nfce_auto_formas,
        nfce_auto_desde: new Date(Date.now() - (Number(corpo.horas) || 24) * 3600 * 1000).toISOString(),
      }))
    } else {
      const { data } = await sb.from("empresa_fiscal")
        .select("empresa_id, nfce_auto_formas, nfce_auto_espera_min, nfce_auto_desde, empresas(nome)")
        .eq("ativo", true).eq("nfce_auto", true).eq("focus_registrada", true)
        .not("nfce_auto_desde", "is", null)
      lojas = data
    }

    for (const loja of lojas ?? []) {
      if (emitidas >= MAX_POR_RODADA) break
      const marcados: string[] = loja.nfce_auto_formas ?? []
      if (!marcados.length) continue
      const nome = (loja as any).empresas?.nome ?? loja.empresa_id
      // O ensaio usa as horas pedidas; a rodada de verdade, no máximo a janela.
      const desde = ensaio ? loja.nfce_auto_desde
        : new Date(Math.max(new Date(loja.nfce_auto_desde).getTime(), Date.now() - JANELA_HORAS * 3600 * 1000)).toISOString()
      const ate = new Date(Date.now() - Math.max(1, Number(loja.nfce_auto_espera_min) || 2) * 60 * 1000).toISOString()

      const cand: { tipo: "pedido" | "comanda"; id: string; rotulo: string }[] = []

      // A forma de pagamento filtra NO BANCO e a consulta vem INTEIRA: com "as 100
      // mais antigas", depois de 100 vendas a nova nunca entrava na lista (visto na
      // CDBom, 14/12/2026: parou de emitir sozinha a partir de 03/12).
      const formasOk = [...new Set(marcados.flatMap((g) => GRUPOS[g] ?? []))]
      if (!formasOk.length) continue

      const coms = await todas(() => sb.from("comandas")
        .select("id, forma_pagamento, fechada_at")
        .eq("empresa_id", loja.empresa_id).eq("status", "fechada").in("forma_pagamento", formasOk)
        .gte("fechada_at", desde).lte("fechada_at", ate))
      coms.sort((x, y) => String(x.fechada_at).localeCompare(String(y.fechada_at)))
      for (const c of coms) if (formasPermitidas(c, marcados)) cand.push({ tipo: "comanda", id: c.id, rotulo: "mesa" })

      const peds = await todas(() => sb.from("pedidos_delivery")
        .select("id, status, origem, forma_pagamento, pagamentos, updated_at")
        .eq("empresa_id", loja.empresa_id).in("status", ["entregue", "pronto"])
        .in("forma_pagamento", [...formasOk, "dividido"])   // 'dividido' tem as partes em `pagamentos`
        .gte("updated_at", desde).lte("updated_at", ate))
      peds.sort((x, y) => String(x.updated_at).localeCompare(String(y.updated_at)))
      for (const p of peds) {
        if (p.status === "pronto" && p.origem !== "balcao") continue   // delivery 'pronto' ainda nao saiu
        if (formasPermitidas(p, marcados)) cand.push({ tipo: "pedido", id: p.id, rotulo: p.origem ?? "pedido" })
      }
      // Quem PEDIU CPF/CNPJ na nota (mig 0480) recebe a nota mesmo pagando numa
      // forma que a loja não emite sozinha (dinheiro, por exemplo).
      const pediram = await todas(() => sb.from("pedidos_delivery")
        .select("id, origem")
        .eq("empresa_id", loja.empresa_id).eq("status", "entregue").not("documento_nota", "is", null)
        .gte("updated_at", desde).lte("updated_at", ate))
      for (const p of pediram) {
        if (!cand.some((c) => c.id === p.id)) cand.push({ tipo: "pedido", id: p.id, rotulo: p.origem ?? "pedido" })
      }
      if (!cand.length) continue

      // Quem ja tem nota (autorizada ou em andamento) fica de fora.
      const idsPed = cand.filter((c) => c.tipo === "pedido").map((c) => c.id)
      const idsCom = cand.filter((c) => c.tipo === "comanda").map((c) => c.id)
      const feitos = new Set<string>()
      const tentPorId = new Map<string, any>()
      for (const [coluna, ids] of [["pedido_id", idsPed], ["comanda_id", idsCom]] as [string, string[]][]) {
        for (const bloco of blocos(ids)) {
          const { data: notas, error: e1 } = await sb.from("nfce_notas").select(coluna).in(coluna, bloco).in("status", ["autorizada", "processando"])
          const { data: tents, error: e2 } = await sb.from("nfce_auto_tentativas").select("*").in(coluna, bloco)
          if (e1 || e2) throw new Error((e1 ?? e2)!.message)
          for (const n of (notas ?? []) as any[]) feitos.add(n[coluna])
          for (const t of (tents ?? []) as any[]) tentPorId.set(t[coluna], t)
        }
      }

      for (const c of cand) {
        if (emitidas >= MAX_POR_RODADA) break
        if (feitos.has(c.id)) continue
        const t = tentPorId.get(c.id)
        if (t && (t.desistiu || new Date(t.proxima_em).getTime() > Date.now())) continue

        if (ensaio) { resumo.push({ loja: nome, id: c.id, tipo: c.tipo, origem: c.rotulo, emitiria: true }); continue }

        emitidas++
        let ok = false, erro = "", pendente = false
        try {
          const r = await fetch(`${SUPABASE_URL}/functions/v1/emitir-nfce`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${SERVICE_KEY}`, apikey: SERVICE_KEY },
            body: JSON.stringify(c.tipo === "comanda" ? { acao: "emitir", comanda_id: c.id } : { acao: "emitir", pedido_id: c.id }),
          })
          const d = await r.json().catch(() => ({}))
          ok = d?.ok === true
          pendente = d?.pendente_classificacao === true
          erro = String(d?.mensagem ?? d?.error ?? `HTTP ${r.status}`).slice(0, 300)
        } catch (e) { erro = String(e).slice(0, 300) }

        if (ok) { resumo.push({ loja: nome, id: c.id, emitida: true }); continue }

        // Item sem classificação fiscal (loja com a trava ligada): não adianta tentar de novo
        // nem avisar o dono a cada pedido. Marca como desistiu+avisado e segue.
        const n = pendente ? MAX_TENTATIVAS : (t?.tentativas ?? 0) + 1
        const desistiu = n >= MAX_TENTATIVAS
        const proxima = new Date(Date.now() + n * 5 * 60 * 1000).toISOString()   // 5, 10, 15 min
        // Indice unico PARCIAL nao serve de alvo do upsert: insere ou atualiza na mao.
        if (t) {
          await sb.from("nfce_auto_tentativas").update({ tentativas: n, ultimo_erro: erro, proxima_em: proxima, desistiu }).eq("id", t.id)
        } else {
          await sb.from("nfce_auto_tentativas").insert({
            empresa_id: loja.empresa_id,
            pedido_id: c.tipo === "pedido" ? c.id : null,
            comanda_id: c.tipo === "comanda" ? c.id : null,
            tentativas: n, ultimo_erro: erro, proxima_em: proxima, desistiu,
            ...(pendente ? { avisado: true } : {}),
          })
        }
        resumo.push({ loja: nome, id: c.id, emitida: false, tentativa: n, erro, ...(pendente ? { pendente_classificacao: true } : {}) })

        if (desistiu && !pendente && !t?.avisado) {
          await sb.from("nfce_auto_tentativas").update({ avisado: true })
            .eq(c.tipo === "pedido" ? "pedido_id" : "comanda_id", c.id)
          await avisarDono(sb,
            `⚠️ *NFC-e automática falhou* — ${nome}\n\nA venda (${c.rotulo}) não conseguiu emitir depois de ${MAX_TENTATIVAS} tentativas.\nMotivo: ${erro}\n\n_A loja pode emitir à mão em Notas Fiscais._`)
        }
      }
    }

    // ── CANCELAMENTO: venda cancelada depois da nota → cancela a nota ──────────
    // Vale pras notas emitidas depois que a loja ligou o automatico (nao mexe em
    // nota antiga nem de loja que desligou). A SEFAZ aceita cancelar por um prazo;
    // passou dele, o emissor recusa e o dono da FWC e avisado pra resolver a mao.
    let canceladas = 0
    for (const loja of ensaio ? [] : (lojas ?? [])) {
      if (canceladas >= MAX_POR_RODADA) break
      const nome = (loja as any).empresas?.nome ?? loja.empresa_id
      const desde = new Date(Math.max(new Date(loja.nfce_auto_desde).getTime(), Date.now() - 3 * 24 * 3600 * 1000)).toISOString()

      const { data: notas } = await sb.from("nfce_notas")
        .select("id, pedido_id, comanda_id, numero")
        .eq("empresa_id", loja.empresa_id).eq("status", "autorizada").gte("created_at", desde).limit(150)
      if (!notas?.length) continue

      const idsPed = notas.map((n: any) => n.pedido_id).filter(Boolean)
      const idsCom = notas.map((n: any) => n.comanda_id).filter(Boolean)
      const cancelados = new Set<string>()
      if (idsPed.length) {
        const { data } = await sb.from("pedidos_delivery").select("id").in("id", idsPed).eq("status", "cancelado")
        for (const p of data ?? []) cancelados.add(p.id)
      }
      if (idsCom.length) {
        const { data } = await sb.from("comandas").select("id").in("id", idsCom).eq("status", "cancelada")
        for (const c of data ?? []) cancelados.add(c.id)
      }
      const alvo = notas.filter((n: any) => cancelados.has(n.pedido_id ?? n.comanda_id))
      if (!alvo.length) continue

      const { data: tents } = await sb.from("nfce_auto_cancel").select("*").in("nota_id", alvo.map((n: any) => n.id))
      const tentPorNota = new Map<string, any>((tents ?? []).map((t: any) => [t.nota_id, t]))

      for (const n of alvo) {
        if (canceladas >= MAX_POR_RODADA) break
        const t = tentPorNota.get(n.id)
        if (t && (t.desistiu || new Date(t.proxima_em).getTime() > Date.now())) continue

        canceladas++
        let ok = false, erro = ""
        try {
          const r = await fetch(`${SUPABASE_URL}/functions/v1/emitir-nfce`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${SERVICE_KEY}`, apikey: SERVICE_KEY },
            body: JSON.stringify({ acao: "cancelar", nota_id: n.id, justificativa: "Venda cancelada no sistema da loja (cancelamento automatico)" }),
          })
          const d = await r.json().catch(() => ({}))
          ok = d?.ok === true
          erro = String(d?.error ?? d?.mensagem ?? `HTTP ${r.status}`).slice(0, 300)
        } catch (e) { erro = String(e).slice(0, 300) }

        if (ok) { resumo.push({ loja: nome, nota: n.numero, cancelada: true }); continue }

        const k = (t?.tentativas ?? 0) + 1
        const desistiu = k >= 3
        const proxima = new Date(Date.now() + k * 5 * 60 * 1000).toISOString()
        if (t) await sb.from("nfce_auto_cancel").update({ tentativas: k, ultimo_erro: erro, proxima_em: proxima, desistiu }).eq("nota_id", n.id)
        else await sb.from("nfce_auto_cancel").insert({ nota_id: n.id, empresa_id: loja.empresa_id, tentativas: k, ultimo_erro: erro, proxima_em: proxima, desistiu })
        resumo.push({ loja: nome, nota: n.numero, cancelada: false, tentativa: k, erro })

        if (desistiu && !t?.avisado) {
          await sb.from("nfce_auto_cancel").update({ avisado: true }).eq("nota_id", n.id)
          await avisarDono(sb,
            `⚠️ *Cancelamento automático da NFC-e falhou* — ${nome}\n\nA venda foi cancelada, mas a nota nº ${n.numero ?? "?"} continua autorizada na SEFAZ.\nMotivo: ${erro}\n\n_Provavelmente passou do prazo de cancelamento: pode ser preciso fazer o evento de cancelamento por fora ou emitir devolução. Avise o contador da loja._`)
        }
      }
    }
  } catch (e) {
    console.error("[nfce-auto] erro:", e)
    return new Response(JSON.stringify({ ok: false, erro: String(e).slice(0, 300) }), { status: 500 })
  }
  return new Response(JSON.stringify({ ok: true, tentadas: emitidas, resumo }), { headers: { "Content-Type": "application/json" } })
})
