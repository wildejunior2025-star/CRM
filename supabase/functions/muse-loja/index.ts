// Conector do Muse (IA da Meta) para as lojas da FWC — protocolo MCP por HTTP.
//
// Duas portas no mesmo endereço:
//  1) MCP (o Muse chama): corpo JSON-RPC, Authorization: Bearer <chave da loja>.
//     A chave fixa a loja: `empresa_id` NUNCA vem do pedido (só na chave de super admin,
//     que escolhe entre as lojas permitidas por nome).
//  2) Tela do Super ADM (action no corpo): Authorization com o login do super admin.
//     Gera, troca e desliga chaves. A chave aparece UMA vez; o banco guarda só o hash.
//
// Sem acesso direto ao banco pra IA: só as ações abaixo. Nada de dinheiro, pedido ou
// cobrança. Toda mudança entra em muse_loja_log (antes/depois).
import { createClient } from "https://esm.sh/@supabase/supabase-js@2"

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? ""
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? ""
const sb = createClient(SUPABASE_URL, SERVICE_KEY)

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
}
const json = (o: unknown, status = 200) =>
  new Response(JSON.stringify(o), { status, headers: { ...CORS, "Content-Type": "application/json" } })

class ErroUso extends Error {}

async function sha256Hex(s: string) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("")
}
function segredo(prefixo: string) {
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  return prefixo + btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=/g, "")
}
const semAcento = (s: unknown) => String(s ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim()
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const brl = (n: number) => `R$ ${Number(n).toFixed(2).replace(".", ",")}`

type Chave = { id: string; escopo: "loja" | "super"; empresa_id: string | null; empresas_permitidas: string[] | null; nome: string }

// ── Resolve qual loja a ação vai mexer ───────────────────────────────────────
async function lojaDaChamada(k: Chave, ref?: string) {
  if (k.escopo === "loja") {
    const { data } = await sb.from("empresas").select("id, nome").eq("id", k.empresa_id).maybeSingle()
    if (!data) throw new ErroUso("Loja não encontrada.")
    return data as { id: string; nome: string }
  }
  const { data: todas } = await sb.from("empresas").select("id, nome").in("id", k.empresas_permitidas ?? []).order("nome")
  const lista = (todas ?? []) as { id: string; nome: string }[]
  if (!lista.length) throw new ErroUso("Esta conexão não tem nenhuma loja liberada.")
  if (!ref && lista.length === 1) return lista[0]
  if (!ref) throw new ErroUso(`Diga qual loja. Liberadas: ${lista.map((l) => l.nome).join(", ")}.`)
  if (UUID.test(ref)) {
    const achou = lista.find((l) => l.id === ref)
    if (achou) return achou
  }
  const q = semAcento(ref)
  const achadas = lista.filter((l) => semAcento(l.nome).includes(q))
  if (achadas.length === 1) return achadas[0]
  throw new ErroUso(achadas.length
    ? `Mais de uma loja combina: ${achadas.map((l) => l.nome).join(", ")}. Seja mais específico.`
    : `Loja não encontrada entre as liberadas: ${lista.map((l) => l.nome).join(", ")}.`)
}

async function registrar(k: Chave, empresaId: string, acao: string, antes: unknown, depois: unknown) {
  await sb.from("muse_loja_log").insert({ chave_id: k.id, empresa_id: empresaId, acao, antes, depois })
}

const PARAM_LOJA = { loja: { type: "string", description: "Nome (ou parte do nome) da loja. Só precisa na conexão de super admin." } }

async function acharProduto(empresaId: string, id: string) {
  if (!UUID.test(String(id || ""))) throw new ErroUso("id inválido: use o id que veio de ver_produtos.")
  const { data } = await sb.from("produtos")
    .select("id, nome, categoria, preco_venda, preco_app, faixas_preco, ifood_item_id, arquivado_em")
    .eq("id", id).eq("empresa_id", empresaId).maybeSingle()
  if (!data || data.arquivado_em) throw new ErroUso("Produto não encontrado nesta loja.")
  return data
}

const FERRAMENTAS: any[] = [
  {
    name: "ver_lojas",
    description: "Lista as lojas que esta conexão pode mexer e se cada uma está aberta ou fechada pra pedidos online.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { title: "Ver lojas", readOnlyHint: true },
    async run(k: Chave) {
      const ids = k.escopo === "loja" ? [k.empresa_id] : (k.empresas_permitidas ?? [])
      const { data } = await sb.from("empresas").select("id, nome, delivery_ativo, delivery_fechado_por").in("id", ids as string[]).order("nome")
      return { lojas: (data ?? []).map((e: any) => ({ id: e.id, nome: e.nome, aberta_pedidos_online: !!e.delivery_ativo, fechada_por: e.delivery_ativo ? null : (e.delivery_fechado_por ?? "não informado") })) }
    },
  },
  {
    name: "fechar_loja",
    description: "Pausa a loja: ela para de receber pedidos online (cardápio mostra fechada). Fica fechada até alguém abrir de novo; o horário de funcionamento não reabre sozinho.",
    inputSchema: { type: "object", properties: { ...PARAM_LOJA }, additionalProperties: false },
    annotations: { title: "Fechar loja", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async run(k: Chave, a: any) {
      const l = await lojaDaChamada(k, a.loja)
      const { data: antes } = await sb.from("empresas").select("delivery_ativo, delivery_fechado_por").eq("id", l.id).maybeSingle()
      const { error } = await sb.from("empresas").update({ delivery_ativo: false, delivery_fechado_por: "manual" }).eq("id", l.id)
      if (error) throw new Error(error.message)
      await registrar(k, l.id, "fechar_loja", antes, { delivery_ativo: false, delivery_fechado_por: "manual" })
      return { situacao: "fechada", loja: l.nome, aviso: "Pedidos pelo iFood não são pausados por aqui: se a loja está no iFood, pausar lá também." }
    },
  },
  {
    name: "abrir_loja",
    description: "Reabre a loja pra pedidos online. Se estiver fora do horário de funcionamento, o sistema pode fechar de novo sozinho.",
    inputSchema: { type: "object", properties: { ...PARAM_LOJA }, additionalProperties: false },
    annotations: { title: "Abrir loja", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async run(k: Chave, a: any) {
      const l = await lojaDaChamada(k, a.loja)
      const { data: antes } = await sb.from("empresas").select("delivery_ativo, delivery_fechado_por").eq("id", l.id).maybeSingle()
      const { error } = await sb.from("empresas").update({ delivery_ativo: true, delivery_fechado_por: null }).eq("id", l.id)
      if (error) throw new Error(error.message)
      await registrar(k, l.id, "abrir_loja", antes, { delivery_ativo: true, delivery_fechado_por: null })
      return { situacao: "aberta", loja: l.nome }
    },
  },
  {
    name: "ver_produtos",
    description: "Procura produtos da loja pelo nome ou categoria e mostra id, preço e categoria. Use antes de mudar preço ou nome pra pegar o id certo. Se vier mais de um parecido, pergunte qual.",
    inputSchema: { type: "object", properties: { ...PARAM_LOJA, busca: { type: "string", description: "Parte do nome ou da categoria. Vazio = primeiros 30." } }, additionalProperties: false },
    annotations: { title: "Ver produtos", readOnlyHint: true },
    async run(k: Chave, a: any) {
      const l = await lojaDaChamada(k, a.loja)
      const { data } = await sb.from("produtos")
        .select("id, nome, categoria, preco_venda, preco_app, ativo").eq("empresa_id", l.id).is("arquivado_em", null).order("nome").limit(1000)
      const q = semAcento(a.busca)
      const lista = (data ?? []).filter((p: any) => !q || semAcento(`${p.nome} ${p.categoria}`).includes(q))
      return {
        loja: l.nome, encontrados: lista.length,
        produtos: lista.slice(0, 30).map((p: any) => ({
          id: p.id, nome: p.nome, categoria: p.categoria, preco_salao: Number(p.preco_venda),
          preco_app_delivery: Number(p.preco_app) > 0 ? Number(p.preco_app) : null, ativo: p.ativo,
        })),
        ...(lista.length > 30 ? { aviso: "Tem mais que 30: refine a busca." } : {}),
      }
    },
  },
  {
    name: "mudar_preco",
    description: "Muda o preço de UM produto. Use o id de ver_produtos. Se o produto tem preço diferente no delivery/app, diga qual mudar em 'qual' (salao, app ou todos). Mostra o preço antes e depois.",
    inputSchema: {
      type: "object",
      properties: {
        ...PARAM_LOJA,
        produto_id: { type: "string" },
        preco: { type: "number", description: "Novo preço em reais, ex.: 44 ou 44.90" },
        qual: { type: "string", enum: ["todos", "salao", "app"], description: "Padrão: todos (só aceito quando os dois preços são iguais)." },
      },
      required: ["produto_id", "preco"], additionalProperties: false,
    },
    annotations: { title: "Mudar preço", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    async run(k: Chave, a: any) {
      const l = await lojaDaChamada(k, a.loja)
      const preco = Math.round(Number(a.preco) * 100) / 100
      if (!Number.isFinite(preco) || preco <= 0 || preco > 10000) throw new ErroUso("Preço inválido: precisa ser maior que zero e até R$ 10.000.")
      const p: any = await acharProduto(l.id, a.produto_id)
      if (p.faixas_preco && (!Array.isArray(p.faixas_preco) || p.faixas_preco.length)) {
        throw new ErroUso("Este produto tem preço por faixa de quantidade. Mude pelo gestor da loja.")
      }
      const qual = a.qual ?? "todos"
      const patch: Record<string, number> = {}
      if (qual === "todos") {
        if (Number(p.preco_app) > 0 && Number(p.preco_app) !== Number(p.preco_venda)) {
          throw new ErroUso(`O salão está ${brl(p.preco_venda)} e o app/delivery ${brl(p.preco_app)}. Pergunte qual mudar (salao, app ou todos) e mande em 'qual'; 'todos' só vale quando são iguais — se quiser igualar, mande qual=salao e qual=app em seguida.`)
        }
        patch.preco_venda = preco
        if (Number(p.preco_app) > 0) patch.preco_app = preco
      } else if (qual === "salao") patch.preco_venda = preco
      else if (qual === "app") patch.preco_app = preco
      else throw new ErroUso("qual deve ser todos, salao ou app.")
      const { error } = await sb.from("produtos").update(patch).eq("id", p.id).eq("empresa_id", l.id)
      if (error) throw new Error(error.message)
      const antes = { preco_venda: Number(p.preco_venda), preco_app: p.preco_app == null ? null : Number(p.preco_app) }
      await registrar(k, l.id, "mudar_preco", { produto: p.nome, ...antes }, { produto: p.nome, ...patch })
      return {
        situacao: "alterado", loja: l.nome, produto: p.nome, antes, depois: patch,
        ...(p.ifood_item_id ? { aviso: "Este item também está no iFood: o preço lá não muda sozinho." } : {}),
      }
    },
  },
  {
    name: "renomear_item",
    description: "Muda o nome de UM produto. Use o id de ver_produtos. Pedidos antigos continuam com o nome que tinham.",
    inputSchema: {
      type: "object",
      properties: { ...PARAM_LOJA, produto_id: { type: "string" }, novo_nome: { type: "string" } },
      required: ["produto_id", "novo_nome"], additionalProperties: false,
    },
    annotations: { title: "Renomear item", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    async run(k: Chave, a: any) {
      const l = await lojaDaChamada(k, a.loja)
      const novo = String(a.novo_nome ?? "").replace(/\s+/g, " ").trim()
      if (!novo) throw new ErroUso("O nome não pode ficar vazio.")
      if (novo.length > 120) throw new ErroUso("Nome grande demais (máximo 120 letras).")
      const p: any = await acharProduto(l.id, a.produto_id)
      const { data: igual } = await sb.from("produtos").select("id").eq("empresa_id", l.id).is("arquivado_em", null)
        .ilike("nome", novo.replace(/[%_]/g, "\\$&")).neq("id", p.id).limit(1)
      if (igual?.length) throw new ErroUso(`Já existe outro produto chamado "${novo}" nesta loja.`)
      const { error } = await sb.from("produtos").update({ nome: novo }).eq("id", p.id).eq("empresa_id", l.id)
      if (error) throw new Error(error.message)
      await registrar(k, l.id, "renomear_item", { nome: p.nome }, { nome: novo })
      return {
        situacao: "alterado", loja: l.nome, antes: p.nome, depois: novo,
        ...(p.ifood_item_id ? { aviso: "Este item também está no iFood: o nome lá não muda sozinho." } : {}),
      }
    },
  },
]

const VERSOES = ["2025-11-25", "2025-06-18", "2025-03-26"]

async function atender(k: Chave, m: any) {
  const ok = (result: unknown) => ({ jsonrpc: "2.0", id: m.id, result })
  const erro = (code: number, message: string) => ({ jsonrpc: "2.0", id: m?.id ?? null, error: { code, message } })
  if (!m || m.jsonrpc !== "2.0" || typeof m.method !== "string") return erro(-32600, "Invalid Request")
  if (m.id === undefined) return null
  if (m.method === "initialize") {
    const pedida = m.params?.protocolVersion
    return ok({
      protocolVersion: VERSOES.includes(pedida) ? pedida : VERSOES[0],
      capabilities: { tools: {} },
      serverInfo: { name: "fwc-lojas", title: "FWC Lojas", version: "1.0.0" },
      instructions: "Ajuda o dono de loja FWC com o dia a dia do cardápio: abrir/fechar a loja pra pedidos online, mudar preço e renomear item. " +
        "Valores em reais. Antes de mudar preço ou nome, use ver_produtos pra achar o id certo; se houver mais de um produto parecido, pergunte qual. " +
        "Depois de mudar, diga ao dono o que era e o que ficou. Não há ferramenta de dinheiro, pedido ou cobrança: se pedirem, diga que isso é pelo gestor da FWC.",
    })
  }
  if (m.method === "ping") return ok({})
  if (m.method === "tools/list") return ok({ tools: FERRAMENTAS.map(({ run, ...t }) => t) })
  if (m.method === "tools/call") {
    const f = FERRAMENTAS.find((x) => x.name === m.params?.name)
    if (!f) return erro(-32602, "Ferramenta desconhecida")
    try {
      const r = await f.run(k, m.params.arguments || {})
      return ok({ content: [{ type: "text", text: JSON.stringify(r) }] })
    } catch (e) {
      if (!(e instanceof ErroUso)) console.error("[muse-loja]", f.name, (e as Error)?.message)
      const texto = e instanceof ErroUso ? e.message : "Erro no sistema. Confira com ver_produtos antes de tentar de novo."
      return ok({ content: [{ type: "text", text: texto }], isError: true })
    }
  }
  return erro(-32601, "Method not found")
}

// ── Tela do Super ADM ────────────────────────────────────────────────────────
async function superAdminDe(req: Request) {
  const jwt = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "").trim()
  if (!jwt) return null
  const { data: u } = await sb.auth.getUser(jwt)
  if (!u?.user) return null
  const { data: p } = await sb.from("profiles").select("perfil").eq("id", u.user.id).maybeSingle()
  return p?.perfil === "super_admin" ? u.user.id : null
}

const CAMPOS = "id, escopo, empresa_id, empresas_permitidas, nome, criada_em, usada_em"

async function telaAcao(req: Request, body: any) {
  if (!(await superAdminDe(req))) return json({ error: "Só o Super ADM." }, 403)
  const endereco = `${SUPABASE_URL}/functions/v1/muse-loja`

  if (body.action === "situacao") {
    const { data: chaves } = await sb.from("muse_loja_chaves").select(CAMPOS).is("revogada_em", null).order("criada_em")
    const lojas = (chaves ?? []).filter((c: any) => c.escopo === "loja")
    const nomes = new Map<string, string>()
    const ids = [...new Set([...lojas.map((c: any) => c.empresa_id), ...(chaves ?? []).flatMap((c: any) => c.empresas_permitidas ?? [])])]
    if (ids.length) {
      const { data: es } = await sb.from("empresas").select("id, nome").in("id", ids)
      for (const e of es ?? []) nomes.set(e.id, e.nome)
    }
    const fmt = (c: any) => ({ ...c, loja_nome: c.empresa_id ? nomes.get(c.empresa_id) ?? null : null, permitidas: (c.empresas_permitidas ?? []).map((i: string) => ({ id: i, nome: nomes.get(i) ?? i })) })
    const { data: log } = await sb.from("muse_loja_log").select("id, empresa_id, acao, antes, depois, criado_em").order("criado_em", { ascending: false }).limit(15)
    return json({ endereco, super: (chaves ?? []).filter((c: any) => c.escopo === "super").map(fmt), lojas: lojas.map(fmt), historico: log ?? [] })
  }

  if (body.action === "gerar_loja") {
    const empresaId = String(body.empresa_id ?? "")
    if (!UUID.test(empresaId)) return json({ error: "Loja inválida." }, 400)
    const { data: e } = await sb.from("empresas").select("id, nome").eq("id", empresaId).maybeSingle()
    if (!e) return json({ error: "Loja não encontrada." }, 404)
    await sb.from("muse_loja_chaves").update({ revogada_em: new Date().toISOString() }).eq("empresa_id", e.id).eq("escopo", "loja").is("revogada_em", null)
    const chave = segredo("fwcl_")
    const { error } = await sb.from("muse_loja_chaves").insert({ escopo: "loja", empresa_id: e.id, nome: e.nome, chave_hash: await sha256Hex(chave) })
    if (error) return json({ error: error.message }, 500)
    return json({ ok: true, chave, endereco, loja: e.nome })
  }

  if (body.action === "gerar_super") {
    const permitidas: string[] = (Array.isArray(body.empresas) ? body.empresas : []).map(String).filter((x: string) => UUID.test(x))
    if (!permitidas.length) return json({ error: "Escolha ao menos uma loja pra liberar." }, 400)
    await sb.from("muse_loja_chaves").update({ revogada_em: new Date().toISOString() }).eq("escopo", "super").is("revogada_em", null)
    const chave = segredo("fwcs_")
    const { error } = await sb.from("muse_loja_chaves").insert({ escopo: "super", empresas_permitidas: permitidas, nome: "Super ADM (teste)", chave_hash: await sha256Hex(chave) })
    if (error) return json({ error: error.message }, 500)
    return json({ ok: true, chave, endereco })
  }

  if (body.action === "revogar") {
    const id = String(body.id ?? "")
    if (!UUID.test(id)) return json({ error: "Conexão inválida." }, 400)
    const { error } = await sb.from("muse_loja_chaves").update({ revogada_em: new Date().toISOString() }).eq("id", id).is("revogada_em", null)
    if (error) return json({ error: error.message }, 500)
    return json({ ok: true })
  }

  return json({ error: "Ação desconhecida." }, 400)
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS })
  if (req.method !== "POST") return json({ error: "Use POST" }, 405)
  let body: any
  try { body = await req.json() } catch { return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400) }

  // Tela do Super ADM
  if (body && typeof body.action === "string") return await telaAcao(req, body)

  // Muse (MCP)
  const chave = (req.headers.get("Authorization") ?? "").match(/^Bearer\s+(\S+)$/i)?.[1]
  const hash = chave ? await sha256Hex(chave) : null
  const { data: k } = hash
    ? await sb.from("muse_loja_chaves").select("id, escopo, empresa_id, empresas_permitidas, nome, usada_em").eq("chave_hash", hash).eq("escopo", "loja").is("revogada_em", null).maybeSingle()
    : { data: null }
  if (!k) return new Response(JSON.stringify({ error: "Chave inválida" }), { status: 401, headers: { ...CORS, "Content-Type": "application/json", "WWW-Authenticate": "Bearer" } })
  if (!k.usada_em || Date.now() - Date.parse(k.usada_em) > 60000) {
    await sb.from("muse_loja_chaves").update({ usada_em: new Date().toISOString() }).eq("id", k.id)
  }
  if (Array.isArray(body)) return json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Lote não suportado" } }, 400)
  const r = await atender(k as Chave, body)
  return r ? json(r) : new Response(null, { status: 202, headers: CORS })
})
