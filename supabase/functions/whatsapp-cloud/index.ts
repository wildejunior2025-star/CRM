// whatsapp-cloud — "cano" novo do WhatsApp via Cloud API oficial da Meta.
//
// Por que existe: o Evolution segura cada número na RAM e só aguenta ~5-10 lojas
// ao mesmo tempo. No Cloud API a Meta hospeda as conexões → escala pra 50-100+.
//
// Arquitetura (sem duplicar o cérebro e sem tocar no Evolution):
//   1. Recebe o webhook da Meta.
//   2. Acha a loja pelo cloud_phone_number_id (whatsapp_config).
//   3. Chama o whatsapp-webhook em modo _test — ele roda TODO o cérebro
//      (Claude, carrinho, cadastro, CEP, fechar pedido) e devolve a resposta
//      SEM enviar pelo Evolution.
//   4. Envia a resposta ao cliente pela Graph API da Meta.
//
// MVP: trata texto. Áudio/imagem/PIX-QR entram numa próxima etapa (precisam do
// download/upload de mídia pela Graph API).

import { serve } from "https://deno.land/std@0.168.0/http/server.ts"
import { createClient } from "https://esm.sh/@supabase/supabase-js@2"
import { guardarMidiaDoChat } from "../_shared/midiaDoChat.ts"
import { responderSemIA, pausarPorAtendimentoHumano } from "../_shared/respostaSemIA.ts"

const SUPABASE_URL  = Deno.env.get("SUPABASE_URL") ?? ""
const SUPABASE_KEY  = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? ""
const CLOUD_TOKEN   = Deno.env.get("WHATSAPP_CLOUD_TOKEN") ?? ""       // token permanente (System User)
const VERIFY_TOKEN  = Deno.env.get("WHATSAPP_VERIFY_TOKEN") ?? ""      // token que a gente define no webhook
const GRAPH_VERSION = Deno.env.get("WHATSAPP_GRAPH_VERSION") ?? "v21.0"
const OPENAI_API_KEY = Deno.env.get("OPENAI_API_KEY") ?? ""            // Whisper (transcrição de áudio)

// ── Baixa mídia da Graph API (por media id) → base64 + mimetype ───────────────
// `token` é o da loja quando ela veio pelo Cadastro Incorporado; senão o global.
async function baixarMidiaCloud(mediaId: string, token: string): Promise<{ base64: string; mimetype: string } | null> {
  try {
    // 1. pega a URL temporária da mídia
    const metaRes = await fetch(`https://graph.facebook.com/${GRAPH_VERSION}/${mediaId}`, {
      headers: { "Authorization": `Bearer ${token}` },
    })
    if (!metaRes.ok) { console.error("[cloud media] meta erro", metaRes.status, (await metaRes.text()).slice(0, 300)); return null }
    const meta = await metaRes.json()
    const mediaUrl = meta?.url
    const mimetype = String(meta?.mime_type ?? "audio/ogg").split(";")[0]
    if (!mediaUrl) return null
    // 2. baixa o binário (a URL da Meta também exige o token)
    const binRes = await fetch(mediaUrl, { headers: { "Authorization": `Bearer ${token}` } })
    if (!binRes.ok) { console.error("[cloud media] download erro", binRes.status); return null }
    const buf = new Uint8Array(await binRes.arrayBuffer())
    let bin = ""
    for (let i = 0; i < buf.length; i++) bin += String.fromCharCode(buf[i])
    return { base64: btoa(bin), mimetype }
  } catch (e) { console.error("[cloud media] exceção", String(e)); return null }
}

// ── Transcreve áudio com Whisper (OpenAI) ─────────────────────────────────────
async function transcreverAudio(base64: string, mimetype: string): Promise<string | null> {
  if (!OPENAI_API_KEY) { console.error("[cloud whisper] sem OPENAI_API_KEY"); return null }
  try {
    const binary = Uint8Array.from(atob(base64), c => c.charCodeAt(0))
    const ext = mimetype.includes("ogg") ? "ogg"
      : (mimetype.includes("mp4") || mimetype.includes("m4a")) ? "mp4"
      : mimetype.includes("mpeg") ? "mp3" : "ogg"
    const form = new FormData()
    form.append("file", new Blob([binary], { type: mimetype }), `audio.${ext}`)
    form.append("model", "whisper-1")
    form.append("language", "pt")
    const res = await fetch("https://api.openai.com/v1/audio/transcriptions", {
      method: "POST",
      headers: { "Authorization": `Bearer ${OPENAI_API_KEY}` },
      body: form,
    })
    if (!res.ok) { console.error("[cloud whisper] erro", (await res.text()).slice(0, 300)); return null }
    const data = await res.json()
    return data.text ?? null
  } catch (e) { console.error("[cloud whisper] exceção", String(e)); return null }
}

// ── 9º dígito do Brasil ───────────────────────────────────────────────────────
// A Meta manda o wa_id de celular BR SEM o 9º dígito (ex.: 55 84 8180-774 →
// 558498180774). Pra ENVIAR de volta, muitas vezes precisa do 9 (55 84 9 xxxx).
// Só normaliza o número de ENVIO — não mexe no `from` usado no cérebro/banco.
function normalizeBrNumber(n: string): string {
  const d = String(n ?? "").replace(/\D/g, "")
  // 55 + DDD(2) + 8 dígitos = 12 → celular sem o 9. Fixo (começa 2-5) não recebe o 9.
  if (d.startsWith("55") && d.length === 12) {
    const ddd = d.slice(2, 4)
    const local = d.slice(4)
    if (/^[6-9]/.test(local)) return `55${ddd}9${local}`
  }
  return d
}

// Espelha a mensagem no chat do painel (a aba Mensagens), pra loja atender tudo
// num lugar só — WhatsApp e link da Loja Online na mesma conversa.
//
// Se o cliente já tinha falado pelo link, a mensagem entra NAQUELA conversa,
// não numa nova: duas linhas do mesmo cliente fariam o atendente responder na
// errada e o cliente receber pela metade. O casamento é pelos 8 últimos
// dígitos, porque o WhatsApp entrega o número com e sem o 9 do celular.
async function espelharNoChat(
  supabase: any, empresaId: string, phone: string, texto: string,
  remetente: "cliente" | "loja", bot = false,
  // Localização que veio na mensagem (mig 0238) — o pininho do WhatsApp traz
  // lat/lng, e é o ponto exato da casa do cliente. Antes ia pro lixo.
  coords: { lat: number; lng: number } | null = null,
  // Foto/áudio já guardados no bucket (mig 0242): vivem 24h.
  midia: { path: string; tipo: string; expiraEm: string } | null = null,
) {
  try {
    const digitos = String(phone ?? "").replace(/\D/g, "")
    const chave = digitos.slice(-8)
    if (!empresaId || !chave || !texto) return
    const { data: existente } = await supabase
      .from("mensagens_chat")
      .select("canal, cliente_ref, cliente_nome")
      .eq("empresa_id", empresaId)
      .like("cliente_ref", `%${chave}`)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle()
    let nome = existente?.cliente_nome ?? null
    if (!nome) {
      const { data: cli } = await supabase
        .from("clientes").select("nome")
        .eq("empresa_id", empresaId)
        .like("telefone_digitos", `%${chave}`)
        .limit(1).maybeSingle()
      nome = cli?.nome ?? null
    }
    await supabase.from("mensagens_chat").insert({
      empresa_id: empresaId,
      canal: existente?.canal ?? "whatsapp",
      cliente_ref: existente?.cliente_ref ?? digitos,
      cliente_nome: nome,
      remetente,
      texto,
      // Fala do robô entra como da loja (é o lado direito da conversa), mas
      // marcada: quem atende precisa saber o que já foi respondido por ele.
      bot,
      lat: coords?.lat ?? null,
      lng: coords?.lng ?? null,
      midia_path:      midia?.path ?? null,
      midia_tipo:      midia?.tipo ?? null,
      midia_expira_em: midia?.expiraEm ?? null,
    })
  } catch (_e) {
    // O espelho é bônus: se falhar, o atendimento pelo WhatsApp segue igual.
  }
}

// Localização que o cliente mandou pelo pininho do WhatsApp (mig 0238).
// deno-lint-ignore-next-line no-explicit-any
function coordsDaMensagem(message: any): { lat: number; lng: number } | null {
  // "Localização atual" e "em tempo real" valem a mesma coisa aqui.
  const loc = message?.location ?? message?.live_location
  const lat = Number(loc?.latitude)
  const lng = Number(loc?.longitude)
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null
  if (lat === 0 && lng === 0) return null
  return { lat, lng }
}

// O que guardar da mensagem quando o robô está desligado (ver whatsapp-webhook).
function textoParaRegistroCloud(message: any): string {
  const t = message?.type
  if (t === "text") return String(message.text?.body ?? "").trim()
  if (t === "interactive") {
    return String(message.interactive?.button_reply?.title ?? message.interactive?.list_reply?.title ?? "").trim()
  }
  if (t === "button") return String(message.button?.text ?? "").trim()
  if (t === "audio") return "🎤 Áudio"
  if (t === "image") {
    const cap = String(message.image?.caption ?? "").trim()
    return cap ? `📷 Foto — ${cap}` : "📷 Foto"
  }
  if (t === "document") return "📄 Documento"
  if (t === "location" || t === "live_location") return "📍 Localização"
  if (t === "sticker") return "🙂 Figurinha"
  if (t === "video") return "🎬 Vídeo"
  return ""
}


// A Graph API não aceita imagem em base64 direto: primeiro sobe o arquivo e
// recebe um id, depois manda a mensagem com esse id. Dois passos, e o primeiro
// é multipart — por isso o FormData.
async function subirImagemNaMeta(phoneNumberId: string, base64: string, token: string): Promise<string | null> {
  try {
    const cru = atob(base64)
    const bytes = new Uint8Array(cru.length)
    for (let i = 0; i < cru.length; i++) bytes[i] = cru.charCodeAt(i)
    const form = new FormData()
    form.append("messaging_product", "whatsapp")
    form.append("type", "image/png")
    form.append("file", new Blob([bytes], { type: "image/png" }), "pix.png")
    const res = await fetch(`https://graph.facebook.com/${GRAPH_VERSION}/${phoneNumberId}/media`, {
      method: "POST",
      headers: { "Authorization": `Bearer ${token}` },
      body: form,
    })
    if (!res.ok) { console.error("[cloud img] upload:", res.status, (await res.text()).slice(0, 300)); return null }
    const d = await res.json()
    return d?.id ? String(d.id) : null
  } catch (e) {
    console.error("[cloud img] erro:", (e as Error)?.message)
    return null
  }
}

async function enviarImagem(phoneNumberId: string, to: string, mediaId: string, caption: string, token: string) {
  try {
    const dest = normalizeBrNumber(to)
    const res = await fetch(`https://graph.facebook.com/${GRAPH_VERSION}/${phoneNumberId}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Authorization": `Bearer ${token}` },
      body: JSON.stringify({
        messaging_product: "whatsapp", to: dest, type: "image",
        image: { id: mediaId, caption },
      }),
    })
    if (!res.ok) console.error("[cloud img] envio:", res.status, (await res.text()).slice(0, 300))
  } catch (e) {
    console.error("[cloud img] envio erro:", (e as Error)?.message)
  }
}

// ── Envio de texto pela Graph API ────────────────────────────────────────────
async function sendText(phoneNumberId: string, to: string, text: string, token: string) {
  try {
    const dest = normalizeBrNumber(to)
    const res = await fetch(`https://graph.facebook.com/${GRAPH_VERSION}/${phoneNumberId}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Authorization": `Bearer ${token}` },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to: dest,
        type: "text",
        text: { body: text, preview_url: true },
      }),
    })
    if (!res.ok) console.error("[cloud send] erro", res.status, (await res.text()).slice(0, 400))
  } catch (e) {
    console.error("[cloud send] exceção", String(e))
  }
}

// Eco de mensagem que a própria loja mandou pelo celular dela. Pausa o robô e
// joga a resposta na conversa do gestor — quem abrir a tela depois precisa ver
// o que o dono já respondeu.
// deno-lint-ignore-next-line no-explicit-any
async function lojaAssumiuCloud(supabase: any, phoneNumberId: string, eco: any) {
  try {
    // No eco, `to` é o cliente (o `from` é o número da própria loja).
    const phone = String(eco?.to ?? "").replace(/\D/g, "")
    const texto = textoParaRegistroCloud(eco).trim()
    if (!phone || !texto) return

    const { data: cfg } = await supabase.from("whatsapp_config")
      .select("empresa_id").eq("cloud_phone_number_id", phoneNumberId).eq("ativo", true).maybeSingle()
    if (!cfg?.empresa_id) return

    // O eco também volta pras mensagens que SAÍRAM daqui. Tudo que o sistema
    // manda fica guardado como assistant: se o texto bate, o eco é nosso.
    const dezMin = new Date(Date.now() - 10 * 60 * 1000).toISOString()
    const { data: nossas } = await supabase.from("whatsapp_conversas")
      .select("content").eq("empresa_id", cfg.empresa_id)
      .like("phone", `%${phone.slice(-8)}`).eq("role", "assistant")
      .gte("created_at", dezMin).limit(20)
    const daMaquina = (Array.isArray(nossas) ? nossas : [])
      .some((m: Record<string, unknown>) => String(m.content ?? "").trim() === texto)
    if (daMaquina) return

    await pausarPorAtendimentoHumano(supabase, cfg.empresa_id, phone)
    await supabase.from("whatsapp_conversas").insert({
      empresa_id: cfg.empresa_id, phone, role: "assistant", content: texto, origem: "loja",
    })

    // Mesma coisa que no Evolution (ver lojaAssumiu no whatsapp-webhook): o
    // Portal lê whatsapp_conversas, o gestor lê mensagens_chat — e lá a
    // conversa de WhatsApp só aparece se a LOJA tiver falado nela. Sem este
    // espelho, quem responde pelo celular some do gestor.
    await espelharNoChat(supabase, cfg.empresa_id, phone, texto, "loja")
    // Já respondido no celular: não entra como não lida no gestor.
    await supabase.from("mensagens_chat").update({ lida: true })
      .eq("empresa_id", cfg.empresa_id)
      .eq("remetente", "cliente")
      .eq("lida", false)
      .like("cliente_ref", `%${phone.slice(-8)}`)
  } catch (e) {
    console.error("[eco] falhou:", e)
  }
}

// ── Número oficial da FWC (mig 0257) ─────────────────────────────────────────
// O número da plataforma ("FWC Inter") não é de loja nem tem robô: o que chega
// nele vai pra caixa de Atendimento do Super ADM (admin_chat). Antes ele estava
// plugado numa loja, e o lojista que respondia a cobrança da mensalidade
// recebia o cardápio do depósito.
//
// O id vem do config_global e fica guardado 1 minuto: este webhook roda a cada
// mensagem de TODAS as lojas, não dá pra ir no banco toda vez só por isso.
let numeroFwcCache: { id: string; em: number } | null = null
// deno-lint-ignore-next-line no-explicit-any
async function numeroDaFwc(supabase: any): Promise<string> {
  if (numeroFwcCache && Date.now() - numeroFwcCache.em < 60_000) return numeroFwcCache.id
  const { data } = await supabase.from("config_global")
    .select("valor").eq("chave", "admin_cloud_phone_number_id").maybeSingle()
  const id = String(data?.valor ?? "").trim()
  numeroFwcCache = { id, em: Date.now() }
  return id
}

// Aviso de entrega de mensagem que a FWC mandou. Nunca volta atrás: um
// "entregue" atrasado não pode apagar o "lido" que já chegou.
// deno-lint-ignore-next-line no-explicit-any
async function statusDaFwc(supabase: any, st: any) {
  const err = st.errors?.[0]
  if (st.status === "failed") {
    await supabase.from("admin_chat").update({
      status: "falhou",
      erro: err ? `${err.code ?? ""} ${err.error_data?.details ?? err.title ?? err.message ?? ""}`.trim() : "falhou na Meta",
    }).eq("message_id", st.id)
  } else if (st.status === "read") {
    await supabase.from("admin_chat").update({ status: "lido" }).eq("message_id", st.id)
  } else if (st.status === "delivered") {
    await supabase.from("admin_chat").update({ status: "entregue" })
      .eq("message_id", st.id).not("status", "in", "(lido,falhou)")
  }
}

// Mensagem que o lojista (ou quem for) mandou pro número oficial.
// deno-lint-ignore-next-line no-explicit-any
async function caixaDaFwc(supabase: any, value: any, message: any) {
  const from = String(message?.from ?? "").replace(/[^0-9]/g, "")
  if (!from) return

  // A Meta reenvia o webhook quando demora a receber o 200. Sem isto a mesma
  // mensagem aparecia duas vezes na conversa.
  if (message.id) {
    const { data: ja } = await supabase.from("admin_chat").select("id").eq("message_id", message.id).maybeSingle()
    if (ja) return
  }

  const nome = String(value?.contacts?.[0]?.profile?.name ?? "").trim() || null
  let texto = ""
  let midia: { path: string; tipo: string; expiraEm: string } | null = null

  const c = coordsDaMensagem(message)
  if (c) {
    texto = `📍 Localização: https://www.google.com/maps?q=${c.lat},${c.lng}`
  } else if (message.type === "text") {
    texto = String(message.text?.body ?? "").trim()
  } else if (message.type === "interactive") {
    texto = String(message.interactive?.button_reply?.title ?? message.interactive?.list_reply?.title ?? "").trim()
  } else if (message.type === "button") {
    texto = String(message.button?.text ?? message.button?.payload ?? "").trim()
  } else if (["image", "audio", "video", "document", "sticker"].includes(message.type)) {
    // Comprovante de PIX da mensalidade chega assim — tem que dar pra abrir.
    // Mesmo bucket e mesmas 24h das lojas, na pasta "admin/".
    const obj = message[message.type] ?? {}
    const arq = obj.id ? await baixarMidiaCloud(String(obj.id), CLOUD_TOKEN) : null
    if (arq?.base64) midia = await guardarMidiaDoChat(supabase, "admin", arq.base64, arq.mimetype)
    const legenda = String(obj.caption ?? "").trim()
    if (message.type === "audio") {
      const t = arq?.base64 ? await transcreverAudio(arq.base64, arq.mimetype) : null
      texto = t?.trim() ? `🎤 ${t.trim()}` : "🎤 Áudio"
    } else {
      const padrao: Record<string, string> = {
        image: "📷 Foto", video: "🎬 Vídeo", sticker: "🙂 Figurinha",
        document: `📄 ${String(obj.filename ?? "Documento")}`,
      }
      texto = legenda || padrao[message.type]
    }
  } else {
    texto = `(mensagem do tipo ${message.type} — abra pelo celular pra ver)`
  }
  if (!texto) return

  // Lojista conhecido? O telefone_contato da loja é o mesmo que recebe a
  // cobrança. Casa pelos 8 últimos dígitos (a Meta tira o 9 do celular).
  const chave = from.slice(-8)
  const { data: emps } = await supabase.from("empresas").select("id, nome, telefone_contato").not("telefone_contato", "is", null)
  const emp = (Array.isArray(emps) ? emps : [])
    .find((e: Record<string, unknown>) => String(e.telefone_contato ?? "").replace(/[^0-9]/g, "").endsWith(chave))

  const { error } = await supabase.from("admin_chat").insert({
    telefone: from, nome, empresa_id: emp?.id ?? null,
    remetente: "cliente", texto, tipo: midia ? "midia" : "texto",
    midia_path: midia?.path ?? null, midia_tipo: midia?.tipo ?? null, midia_expira_em: midia?.expiraEm ?? null,
    message_id: message.id ?? null, lida: false,
  })
  if (error) { console.error("[fwc] não gravou a mensagem:", error.message); return }
  await avisarDono(supabase, from, (emp?.nome as string) ?? nome, texto)
}

// O dono não fica olhando o Super ADM o dia todo: conversa nova no número
// oficial vira um aviso no WhatsApp pessoal dele (config_global.super_admin_phone).
// Sai pelo Evolution (admin_sender_instance), porque o número oficial não pode
// escrever primeiro sem modelo aprovado. Quem manda 5 mensagens seguidas gera
// 1 aviso só: se já havia outra não lida dele nos últimos 30 min, fica quieto.
// deno-lint-ignore-next-line no-explicit-any
async function avisarDono(supabase: any, from: string, quem: string | null, texto: string) {
  try {
    const url = (Deno.env.get("EVOLUTION_API_URL") ?? "").replace(/[/]$/, "")
    const key = Deno.env.get("EVOLUTION_API_KEY") ?? ""
    if (!url || !key) return

    const desde = new Date(Date.now() - 30 * 60_000).toISOString()
    const { count } = await supabase.from("admin_chat").select("id", { count: "exact", head: true })
      .eq("remetente", "cliente").eq("lida", false).eq("telefone", from).gte("created_at", desde)
    if ((count ?? 0) > 1) return

    const { data: cfgs } = await supabase.from("config_global").select("chave, valor")
      .in("chave", ["super_admin_phone", "admin_sender_instance"])
    const cfg: Record<string, string> = {}
    for (const r of cfgs ?? []) cfg[r.chave] = String(r.valor ?? "").trim()
    let destino = String(cfg.super_admin_phone ?? "").replace(/[^0-9]/g, "")
    if (!destino) return
    if (!destino.startsWith("55")) destino = "55" + destino

    const tel = from.length >= 12 ? `(${from.slice(2, 4)}) ${from.slice(4, -4)}-${from.slice(-4)}` : from
    const trecho = texto.length > 300 ? texto.slice(0, 300) + "…" : texto
    const aviso = `🔔 *Mensagem no número oficial da FWC*\n\n*${quem ?? "Sem nome"}* · ${tel}\n${trecho}\n\nResponder: https://app.fwcinter.com/super-admin`

    const res = await fetch(`${url}/message/sendText/${cfg.admin_sender_instance || "crmadmin"}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", apikey: key },
      body: JSON.stringify({ number: destino, text: aviso }),
    })
    if (!res.ok) console.error("[fwc] aviso ao dono falhou:", res.status, (await res.text()).slice(0, 200))
  } catch (e) {
    console.error("[fwc] aviso ao dono falhou:", (e as Error)?.message)
  }
}

// ── Processa uma mensagem recebida ───────────────────────────────────────────
async function processar(body: any) {
  const supabase = createClient(SUPABASE_URL, SUPABASE_KEY)

  const value   = body?.entry?.[0]?.changes?.[0]?.value
  const phoneNumberId = value?.metadata?.phone_number_id

  // ── Número oficial da FWC: caixa do Super ADM, sem robô (mig 0257) ──
  // Vem ANTES de procurar loja: esse número não é de loja nenhuma.
  if (phoneNumberId && phoneNumberId === await numeroDaFwc(supabase)) {
    const sts = Array.isArray(value?.statuses) ? value.statuses : []
    for (const st of sts) await statusDaFwc(supabase, st)
    const msgs = Array.isArray(value?.messages) ? value.messages : []
    for (const m of msgs) await caixaDaFwc(supabase, value, m)
    return
  }

  // ── Aviso de entrega (mig 0150) ──
  // A Meta responde 200 na hora ("aceitei") e só aqui diz se ENTREGOU ou falhou,
  // com o motivo. Antes isto era descartado, então a tela dizia "enviado" pra
  // mensagem que morreu no caminho (número errado, 9º dígito, bloqueio, 24h).
  const statuses = value?.statuses
  if (Array.isArray(statuses) && statuses.length) {
    for (const st of statuses) {
      const err = st.errors?.[0]
      await supabase.from("whatsapp_envios").update({
        status:    st.status === "failed" ? "falhou" : st.status,
        erro_code: err?.code ?? null,
        erro_msg:  err ? (err.error_data?.details ?? err.title ?? err.message ?? null) : null,
        updated_at: new Date().toISOString(),
      }).eq("message_id", st.id)
      // A mesma correção na conversa normal (mig 0215): sem isto, a comanda do
      // fiado que a Meta recusou continuava gravada como enviada, e a loja ia
      // cobrar achando que tinha avisado o cliente.
      if (st.status === "failed") {
        await supabase.from("whatsapp_conversas").update({
          falhou: true,
          erro: err ? `${err.code ?? ""} ${err.error_data?.details ?? err.title ?? err.message ?? ""}`.trim() : "falhou na Meta",
        }).eq("message_id", st.id)
        console.error("[cloud] mensagem falhou", st.id, JSON.stringify(err))
      }
    }
    return
  }

  // ── A LOJA ASSUMIU A CONVERSA (coexistência) ──────────────────────────────
  // Na coexistência o dono continua usando o WhatsApp Business no celular. Toda
  // mensagem que ele manda de lá volta pra cá como eco — e é por ela que o robô
  // sabe que tem gente atendendo e cala a boca naquele número por 12 horas.
  //
  // Só chega se o app estiver inscrito no campo `message_echoes` na Meta. Sem a
  // inscrição isto nunca roda: não quebra nada, só não pausa sozinho.
  const ecos = value?.message_echoes
  if (Array.isArray(ecos) && ecos.length) {
    for (const eco of ecos) {
      await lojaAssumiuCloud(supabase, phoneNumberId, eco)
    }
    return
  }

  const message = value?.messages?.[0]
  if (!phoneNumberId || !message) return          // outros eventos: ignora

  const from = String(message.from ?? "").replace(/\D/g, "")
  if (!from) return

  // Acha a loja dona desse número
  const { data: cfg } = await supabase
    .from("whatsapp_config")
    .select("empresa_id, instance_name, cloud_phone_number_id, ativo, ia_ativo, resposta_link_ativo, resposta_link_texto, resposta_produto_ativo, resposta_presencial_ativo, ouvir_audio_ativo, texto_fechado, recado_ativo, recado_texto, recado_palavras, recado_dias, recado_hora_inicio, recado_hora_fim, recado_pula_feriado, empresas(nome, slug, agendamento_ativo, presencial_ativo, delivery_ativo, delivery_fechado_por, feriados_fecha, horarios_funcionamento, horario_abertura, horario_fechamento, endereco, numero, bairro, cidade, estado, latitude, longitude, raio_entrega_km, aceita_entrega, aceita_retirada, taxa_entrega, taxas_entrega_bairro, taxas_entrega_km, tempo_entrega_min, tempo_entrega_max)")
    .eq("cloud_phone_number_id", phoneNumberId)
    .eq("ativo", true)
    .maybeSingle()
  if (!cfg) { console.error("[cloud] nenhuma loja para phone_number_id", phoneNumberId); return }
  // O cérebro (whatsapp-webhook) acha a loja pelo instance_name, então este
  // valor tem que ser o MESMO que está gravado — e o padrão do Cadastro
  // Incorporado é `cloud_<empresa sem hífen>` (ver whatsapp-cloud-signup).
  //
  // Dois detalhes que já quebraram na prática: desconectar o QR deixa o campo
  // como string VAZIA, e `??` não pega vazio — o cérebro recebia instância em
  // branco e não achava loja nenhuma. E o antigo palpite `cloud_<phone_id>`
  // nunca existiu no banco, então também não achava.
  const instanceName = String(cfg.instance_name ?? "").trim()
    || `cloud_${String(cfg.empresa_id ?? "").replace(/-/g, "")}`

  // Token: o da loja (Cadastro Incorporado) quando existir; senão o do app.
  // Sem isso, número conectado pela própria loja não responderia.
  let token = CLOUD_TOKEN
  if (cfg.empresa_id) {
    const { data: tok } = await supabase
      .from("whatsapp_cloud_tokens")
      .select("token")
      .eq("empresa_id", cfg.empresa_id)
      .maybeSingle()
    if (tok?.token) token = tok.token
  }
  if (!token) { console.error("[cloud] sem token para phone_number_id", phoneNumberId); return }

  // RESPOSTA DA CAMPANHA — vem antes de tudo, inclusive do interruptor da IA.
  //
  // Quem clica num botão de resposta rápida de TEMPLATE não chega aqui como
  // "interactive": a Meta manda type "button", com o texto em message.button.
  // Sem este trecho a resposta caía no "só consigo te atender por texto" — e o
  // cliente que pediu pra não receber ficaria sem registro nenhum, recebendo
  // tudo de novo na campanha seguinte. É assim que se ganha uma denúncia.
  // O rodapé do template promete "responda SAIR" — então SAIR digitado tem que
  // valer tanto quanto o botão, senão a promessa é mentira.
  const textoBotao = message.type === "button"
    ? String(message.button?.text ?? message.button?.payload ?? "").trim()
    : message.type === "text" && /^\s*sair[.!]?\s*$/i.test(String(message.text?.body ?? ""))
      ? "prefiro não receber"
      : ""
  if (textoBotao) {
    const t = textoBotao.toLowerCase()
    const querSim  = t.includes("pode mandar") || t.includes("quero receber")
    const querNao  = t.includes("prefiro n")  || t.includes("não receber") || t.includes("nao receber")

    if (querSim || querNao) {
      // O `from` da Meta vem SEM o 9º dígito no Nordeste (5584 8774-7166) e o
      // cadastro guarda COM o 9. Comparar o texto cru não achava ninguém: o
      // cliente recebia o "Show!" e o banco continuava sem resposta nenhuma.
      // O RPC casa pelas duas formas e guarda a resposta mesmo se não casar.
      const { data: marcados } = await supabase.rpc("campanha_registrar_resposta", {
        p_empresa_id: cfg.empresa_id, p_telefone: from,
        p_texto: textoBotao, p_aceita: querSim,
      })
      if (!marcados) {
        console.error("[cloud] resposta de campanha sem cadastro casado", from, textoBotao)
      }

      await sendText(
        phoneNumberId, from,
        querSim
          ? "Show! 😊 Toda vez que sair o cardápio do dia eu te aviso por aqui. Se um dia enjoar, é só responder *SAIR*."
          : "Beleza, não te mando mais o cardápio. 👍 Quando quiser pedir, é só chamar aqui que eu te atendo.",
        token
      )
      return
    }

    // Botão que o código não soube ler (rótulo mudou no template, campanha
    // nova com outra pergunta). Guarda assim mesmo: se a gente reescrever o
    // template amanhã e esquecer desta lista, a resposta do cliente fica no
    // banco pra ser recuperada, em vez de sumir sem deixar rastro.
    if (message.type === "button") {
      await supabase.rpc("campanha_registrar_resposta", {
        p_empresa_id: cfg.empresa_id, p_telefone: from,
        p_texto: textoBotao, p_aceita: null,
      })
      console.error("[cloud] botão de campanha não reconhecido", from, textoBotao)
    }
  }

  // LOCALIZAÇÃO: entra na conversa do gestor mesmo com o robô ligado (mig
  // 0238). O robô não sabe o que fazer com um pino, mas quem atende sabe: é o
  // ponto exato da entrega, e a loja aproveita com um clique.
  {
    const c = coordsDaMensagem(message)
    if (c && cfg.empresa_id && cfg.ia_ativo) {
      await espelharNoChat(supabase, cfg.empresa_id, from, "📍 Localização", "cliente", false, c)
    }
  }

  // Vendedor IA desligado: não responde NADA. Sem esta linha, as respostas de
  // "só entendo texto" (áudio e foto) saíam mesmo com o interruptor desligado,
  // porque elas são enviadas aqui, antes de chamar o cérebro.
  if (!cfg.ia_ativo) {
    // Mesma razão do whatsapp-webhook: robô desligado não pode significar
    // mensagem perdida. A loja atende pelo gestor, e pra isso precisa ter o
    // que o cliente escreveu.
    let conteudo = textoParaRegistroCloud(message)

    // ÁUDIO VIRA TEXTO (mig 0315), igual ao Evolution: o cliente fala, o robô
    // de graça responde pelo texto. Só a transcrição custa (~US$ 0,006 o
    // minuto) — a resposta continua saindo do banco.
    let audioTranscrito = ""
    if (cfg.ouvir_audio_ativo === true && message.type === "audio" && message.audio?.id) {
      const arq = await baixarMidiaCloud(String(message.audio.id), token)
      const texto = arq?.base64 ? await transcreverAudio(arq.base64, arq.mimetype) : null
      if (texto?.trim()) {
        audioTranscrito = texto.trim()
        conteudo = `🎤 ${audioTranscrito}`
        console.log("[cloud link] áudio transcrito:", audioTranscrito.slice(0, 80))
      }
    }

    if (cfg.empresa_id && conteudo) {
      await supabase.from("whatsapp_conversas").insert({
        empresa_id: cfg.empresa_id, phone: from, role: "user", content: conteudo,
      })
      // Robô desligado é quando tem gente atendendo à mão — e é essa pessoa
      // que precisa abrir a foto do comprovante ou ouvir o áudio (mig 0242).
      let midiaOff = null
      const idOff = message.type === "image" ? message.image?.id
                  : message.type === "audio" ? message.audio?.id
                  : null
      if (idOff) {
        const arq = await baixarMidiaCloud(String(idOff), token)
        if (arq?.base64) {
          midiaOff = await guardarMidiaDoChat(supabase, cfg.empresa_id, arq.base64, arq.mimetype)
        }
      }
      await espelharNoChat(supabase, cfg.empresa_id, from, conteudo, "cliente", false, coordsDaMensagem(message), midiaOff)

      // Resposta automática com o link do cardápio (mig 0226). Aqui a janela de
      // 24h da Meta não atrapalha: o cliente ACABOU de escrever, então texto
      // livre é permitido e não é cobrado.
      await responderSemIA({
        supabase, cfg: cfg as Record<string, unknown>, phone: from,
        mensagem: audioTranscrito || conteudo,
        enviar: (texto: string) => sendText(phoneNumberId, from, texto, token),
        espelhar: (texto: string) =>
          espelharNoChat(supabase, cfg.empresa_id, from, texto, "loja", true),
      })
    }
    return
  }

  // Extrai o texto (MVP: texto e botões/listas)
  //
  // A LOCALIZAÇÃO não tem texto — e caía no "só consigo te atender por texto"
  // logo abaixo, que é a pior resposta possível pra quem acabou de fazer
  // exatamente o que o robô pediu. Ela segue pro cérebro como localização
  // mesmo, e lá o código lê o ponto (mig 0239).
  const coordsCloud = coordsDaMensagem(message)
  // Id da mídia na Graph API, pra baixar e guardar depois que a empresa for
  // conhecida (o caminho no bucket começa pelo empresa_id).
  let midiaCrua: { id: string; legenda: string } | null = null
  let text = ""
  if (coordsCloud) {
    text = "📍 Localização"
  } else if (message.type === "text") {
    text = String(message.text?.body ?? "").trim()
  } else if (message.type === "interactive") {
    text = String(
      message.interactive?.button_reply?.title ??
      message.interactive?.list_reply?.title ?? ""
    ).trim()
  } else if (message.type === "audio") {
    // Áudio/nota de voz: baixa da Graph API e transcreve com Whisper.
    const mediaId = message.audio?.id
    const midia = mediaId ? await baixarMidiaCloud(String(mediaId), token) : null
    if (mediaId) midiaCrua = { id: String(mediaId), legenda: "" }
    const transcricao = midia ? await transcreverAudio(midia.base64, midia.mimetype) : null
    if (transcricao?.trim()) {
      text = transcricao.trim()
      console.log("[cloud audio] transcrito:", text)
    } else {
      await sendText(phoneNumberId, from, "Oi! 😊 Não consegui entender o áudio. Pode escrever por texto?", token)
      return
    }
  } else if (message.type === "image") {
    // A FOTO deixou de ser recusada (mig 0242). Ela é guardada pra loja abrir
    // no chat, e a legenda — quando tem — segue pro cérebro como texto. Sem
    // legenda, o robô diz que recebeu e pede pra escrever: ele não lê imagem,
    // mas a pessoa que vai atender lê.
    const cap = String(message.image?.caption ?? "").trim()
    text = cap || "📷 Foto"
    midiaCrua = { id: String(message.image?.id ?? ""), legenda: cap }
  } else {
    // documento/vídeo ainda não suportados por aqui
    await sendText(phoneNumberId, from, "Oi! 😊 Por enquanto consigo te atender melhor por *texto*. Pode escrever o que você precisa?", token)
    return
  }
  if (!text) return

  // A foto/áudio vai pro bucket antes de qualquer coisa (mig 0242): a Meta só
  // entrega o arquivo por pouco tempo depois que ele chega, e o cérebro pode
  // demorar. Guardado aqui, a loja abre no chat mesmo que o resto falhe.
  //
  // O ESPELHO da mensagem do cliente é feito pelo cérebro (que roda em modo
  // _test e grava por lá), então a mídia é anexada na linha que ele criou.
  let midiaSalva = null
  if (midiaCrua?.id && cfg.empresa_id) {
    const arq = await baixarMidiaCloud(midiaCrua.id, token)
    if (arq?.base64) {
      midiaSalva = await guardarMidiaDoChat(supabase, cfg.empresa_id, arq.base64, arq.mimetype)
    }
  }

  // Chama o cérebro (whatsapp-webhook) em modo _test — roda tudo e devolve a
  // resposta, sem enviar pelo Evolution.
  const payload = {
    event: "messages.upsert",
    instance: instanceName,
    _test: true,
    // A mídia já foi salva aqui; o cérebro é quem cria a linha da conversa,
    // então ele recebe o anexo pronto pra pendurar nela.
    _midia: midiaSalva,
    data: {
      key: { remoteJid: `${from}@s.whatsapp.net`, fromMe: false },
      messageType: coordsCloud ? "locationMessage" : "conversation",
      message: coordsCloud
        ? { locationMessage: { degreesLatitude: coordsCloud.lat, degreesLongitude: coordsCloud.lng } }
        : { conversation: text },
    },
  }

  let resposta = ""
  let extras: string[] = []
  let pixQr = ""
  let pixNumero = ""
  let pixMinutos = 27
  try {
    const res = await fetch(`${SUPABASE_URL}/functions/v1/whatsapp-webhook`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${SUPABASE_KEY}`,
        "x-bot-test": "1",
      },
      body: JSON.stringify(payload),
    })
    const data = await res.json().catch(() => ({} as any))
    resposta = data?.resposta ?? ""
    // Mensagens que vão DEPOIS da resposta — hoje é o código PIX copia-e-cola.
    // Sem isto o cliente lia "⬇️ Código PIX:" e não vinha nada: o pedido ficava
    // fechado esperando um pagamento que ele não tinha como fazer.
    extras = Array.isArray(data?.extraMsgs) ? data.extraMsgs.filter(Boolean) : []
    pixQr = String(data?.pixQr ?? "")
    pixNumero = String(data?.pixNumero ?? "")
    if (Number(data?.pixMinutos) > 0) pixMinutos = Number(data.pixMinutos)
    // Loja fechada: o cérebro salva a mensagem mas não a devolve no corpo — busca a última do bot
    if (!resposta && data?.fechado) {
      const { data: ult } = await supabase
        .from("whatsapp_conversas")
        .select("content")
        .eq("phone", from)
        .eq("role", "assistant")
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle()
      resposta = ult?.content ?? ""
    }
  } catch (e) {
    console.error("[cloud] erro ao chamar o cérebro", String(e))
  }

  // ORDEM: QR, depois a resposta, depois o código. A resposta termina com
  // "⬇️ *Código PIX:*" — a seta aponta pra mensagem SEGUINTE, que tem que ser o
  // código copia-e-cola. É a mesma ordem que sai no Evolution; se o QR entrasse
  // no meio, a seta apontaria pra imagem e o cliente ficaria procurando o texto.
  if (pixQr) {
    const idMidia = await subirImagemNaMeta(phoneNumberId, pixQr, token)
    if (idMidia) {
      await enviarImagem(
        phoneNumberId, from, idMidia,
        `📱 *QR Code PIX${pixNumero ? ` — Pedido #${pixNumero}` : ""}*\n\n⏳ Você tem *${pixMinutos} minutos* para pagar.\n\n⚠️ Seu pedido *ainda não está sendo preparado*. Ele só começa depois que o pagamento for confirmado.`,
        token,
      )
    }
  }

  if (resposta) await sendText(phoneNumberId, from, resposta, token)

  for (const extra of extras) {
    await sendText(phoneNumberId, from, extra, token)
  }
}

// ── serve ────────────────────────────────────────────────────────────────────
serve(async (req) => {
  const url = new URL(req.url)

  // Verificação do webhook exigida pela Meta (GET com hub.challenge)
  if (req.method === "GET") {
    const mode      = url.searchParams.get("hub.mode")
    const token     = url.searchParams.get("hub.verify_token")
    const challenge = url.searchParams.get("hub.challenge")
    if (mode === "subscribe" && token === VERIFY_TOKEN) {
      return new Response(challenge ?? "", { status: 200 })
    }
    return new Response("forbidden", { status: 403 })
  }

  if (req.method !== "POST") return new Response("ok", { status: 200 })

  let body: any = null
  try { body = await req.json() } catch { return new Response("ok", { status: 200 }) }

  // A Meta exige 200 rápido — responde já e processa em background.
  const work = processar(body).catch((e) => console.error("[cloud] processar exceção", String(e)))
  // @ts-ignore EdgeRuntime existe no runtime Deno da Supabase
  if (typeof EdgeRuntime !== "undefined" && EdgeRuntime.waitUntil) {
    // @ts-ignore
    EdgeRuntime.waitUntil(work)
  } else {
    await work
  }

  return new Response("ok", { status: 200 })
})
