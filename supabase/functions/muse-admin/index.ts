// Conector do Muse (IA da Meta) do DONO DO SISTEMA (Wilde) — MCP por HTTP.
// Separado do conector das lojas (muse-loja): aqui é a gestão da FWC.
//
// Duas portas no mesmo endereço:
//  1) MCP (o Muse chama): JSON-RPC, Authorization: Bearer <chave do dono>.
//  2) Tela do Super ADM (action no corpo): login do super admin gera/desliga a chave.
//     A chave aparece UMA vez; o banco guarda só o hash.
//
// Versão 1: Escritório (funcionários de IA). Ler tudo; decidir tarefa por tarefa
// (aprovar / mandar refazer / arquivar). Sem dinheiro, sem apagar, sem mexer em rotina.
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
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

async function sha256Hex(s: string) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("")
}
function segredo(prefixo: string) {
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  return prefixo + btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=/g, "")
}
const corta = (s: unknown, n: number) => { const t = String(s ?? ""); return t.length > n ? t.slice(0, n) + "…" : t }
const quando = (iso: string | null) => iso
  ? new Date(iso).toLocaleString("pt-BR", { timeZone: "America/Fortaleza", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" })
  : null

async function nomesDosAgentes() {
  const { data } = await sb.from("escritorio_agentes").select("id, nome, cargo")
  return new Map((data ?? []).map((a: any) => [a.id, `${a.nome} (${a.cargo})`]))
}

const ROTULO: Record<string, string> = {
  fila: "na fila", trabalhando: "trabalhando", aprovacao: "esperando a aprovação do Wilde",
  aprovado: "aprovado", erro: "deu erro", arquivado: "arquivado",
}

const FERRAMENTAS: any[] = [
  {
    name: "escritorio_resumo",
    description: "Visão geral do Escritório (a equipe de funcionários de IA da FWC): meta do mês, se a rotina diária está ligada, quantas tarefas em cada situação, custo do mês e quantas esperam a aprovação do Wilde.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { title: "Resumo do Escritório", readOnlyHint: true },
    async run() {
      const mes = new Date(); mes.setDate(1); mes.setHours(0, 0, 0, 0)
      const [{ data: cfg }, { data: ag }, { data: tarefas }, { data: msgs }] = await Promise.all([
        sb.from("escritorio_config").select("meta_do_mes, limite_mensal_usd, rotina_ativa, ultimo_planejamento").eq("id", 1).maybeSingle(),
        sb.from("escritorio_agentes").select("id, ativo"),
        sb.from("escritorio_tarefas").select("status, custo_usd, created_at").gte("created_at", new Date(Date.now() - 45 * 86400000).toISOString()).limit(1000),
        sb.from("escritorio_mensagens").select("custo_usd").gte("created_at", mes.toISOString()).limit(1000),
      ])
      const por: Record<string, number> = {}
      let custo = 0
      for (const t of tarefas ?? []) {
        por[ROTULO[t.status] ?? t.status] = (por[ROTULO[t.status] ?? t.status] ?? 0) + 1
        if (new Date(t.created_at) >= mes) custo += Number(t.custo_usd || 0)
      }
      for (const m of msgs ?? []) custo += Number(m.custo_usd || 0)
      const { count: aguardando } = await sb.from("escritorio_tarefas").select("id", { count: "exact", head: true }).eq("status", "aprovacao")
      return {
        meta_do_mes: cfg?.meta_do_mes ?? null,
        rotina_diaria_ligada: !!cfg?.rotina_ativa,
        funcionarios_ativos: (ag ?? []).filter((a: any) => a.ativo).length,
        esperando_aprovacao_do_wilde: aguardando ?? 0,
        tarefas_ultimos_45_dias_por_situacao: por,
        custo_do_mes_usd: Math.round(custo * 100) / 100,
        limite_mensal_usd: cfg?.limite_mensal_usd == null ? null : Number(cfg.limite_mensal_usd),
      }
    },
  },
  {
    name: "escritorio_equipe",
    description: "Lista os funcionários de IA: nome, cargo, sala, se estão ativos e o que entregam.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { title: "Equipe do Escritório", readOnlyHint: true },
    async run() {
      const { data } = await sb.from("escritorio_agentes").select("id, nome, cargo, sala, ativo, resumo, entregas, rotina_dias, rotina_titulo").order("ordem")
      return { equipe: (data ?? []).map((a: any) => ({ ...a, resumo: corta(a.resumo, 200), entregas: corta(a.entregas, 200) })) }
    },
  },
  {
    name: "escritorio_caixa",
    description: "Lista as tarefas que esperam a aprovação do Wilde (Caixa de aprovação): id, quem fez, título, quando e um trecho. Use escritorio_ver_tarefa pra ler uma inteira. Mais novas primeiro.",
    inputSchema: {
      type: "object",
      properties: { agente: { type: "string", description: "Filtra por parte do nome do funcionário (ex.: Caio)." }, limite: { type: "integer", description: "Padrão 20, máximo 60." } },
      additionalProperties: false,
    },
    annotations: { title: "Caixa de aprovação", readOnlyHint: true },
    async run(_k: unknown, a: any) {
      const nomes = await nomesDosAgentes()
      const { data } = await sb.from("escritorio_tarefas").select("id, agente_id, titulo, created_at, entregue_em, resultado")
        .eq("status", "aprovacao").order("created_at", { ascending: false }).limit(300)
      const q = String(a.agente ?? "").toLowerCase().trim()
      const lista = (data ?? []).filter((t: any) => !q || String(nomes.get(t.agente_id) ?? "").toLowerCase().includes(q))
      const n = Math.min(Math.max(Number(a.limite) || 20, 1), 60)
      return {
        total_na_caixa: lista.length,
        tarefas: lista.slice(0, n).map((t: any) => ({
          id: t.id, funcionario: nomes.get(t.agente_id) ?? t.agente_id, titulo: t.titulo,
          entregue_em: quando(t.entregue_em ?? t.created_at), trecho: corta(t.resultado, 220),
        })),
      }
    },
  },
  {
    name: "escritorio_ver_tarefa",
    description: "Mostra UMA tarefa inteira do Escritório: o que foi pedido, o que o funcionário entregou e o feedback anterior. Use o id de escritorio_caixa.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false },
    annotations: { title: "Ver tarefa", readOnlyHint: true },
    async run(_k: unknown, a: any) {
      if (!UUID.test(String(a.id ?? ""))) throw new ErroUso("id inválido: use o id de escritorio_caixa.")
      const { data: t } = await sb.from("escritorio_tarefas").select("*").eq("id", a.id).maybeSingle()
      if (!t) throw new ErroUso("Tarefa não encontrada.")
      const nomes = await nomesDosAgentes()
      return {
        id: t.id, funcionario: nomes.get(t.agente_id) ?? t.agente_id, titulo: t.titulo, situacao: ROTULO[t.status] ?? t.status,
        pedido: corta(t.pedido, 3000), entrega: corta(t.resultado, 8000), feedback_anterior: t.feedback ?? null, erro: t.erro ?? null,
        entregue_em: quando(t.entregue_em),
      }
    },
  },
  {
    name: "escritorio_decidir",
    description: "Decide UMA tarefa da Caixa de aprovação: 'aprovar', 'refazer' (precisa de feedback dizendo o que mudar; o funcionário refaz sozinho em alguns minutos) ou 'arquivar'. Uma por vez, e só depois do Wilde dizer qual e o que fazer: nunca decida várias de uma vez nem por conta própria. Aprovar só marca como aprovada; não publica nada em lugar nenhum.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        decisao: { type: "string", enum: ["aprovar", "refazer", "arquivar"] },
        feedback: { type: "string", description: "Obrigatório em 'refazer': o que o funcionário deve mudar." },
      },
      required: ["id", "decisao"], additionalProperties: false,
    },
    annotations: { title: "Decidir tarefa", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async run(_k: unknown, a: any) {
      if (!UUID.test(String(a.id ?? ""))) throw new ErroUso("id inválido: use o id de escritorio_caixa.")
      const { data: t } = await sb.from("escritorio_tarefas").select("id, titulo, status").eq("id", a.id).maybeSingle()
      if (!t) throw new ErroUso("Tarefa não encontrada.")
      if (t.status !== "aprovacao") throw new ErroUso(`Esta tarefa não está esperando aprovação (está ${ROTULO[t.status] ?? t.status}).`)
      let patch: Record<string, unknown>
      if (a.decisao === "aprovar") patch = { status: "aprovado" }
      else if (a.decisao === "arquivar") patch = { status: "arquivado" }
      else if (a.decisao === "refazer") {
        const fb = String(a.feedback ?? "").trim()
        if (!fb) throw new ErroUso("Pra mandar refazer, diga o que mudar em 'feedback'.")
        patch = { status: "fila", feedback: fb.slice(0, 2000), erro: null }
      } else throw new ErroUso("decisao deve ser aprovar, refazer ou arquivar.")
      const { error } = await sb.from("escritorio_tarefas").update(patch).eq("id", t.id).eq("status", "aprovacao")
      if (error) throw new Error(error.message)
      await sb.from("muse_loja_log").insert({ acao: `admin:escritorio_${a.decisao}`, antes: { tarefa: t.titulo, status: t.status }, depois: patch })
      return { situacao: "feito", tarefa: t.titulo, decisao: a.decisao, ...(a.decisao === "refazer" ? { aviso: "Volta pra fila; o funcionário refaz em alguns minutos." } : {}) }
    },
  },
  {
    name: "escritorio_cerebro",
    description: "Lê o 'Cérebro da empresa': as anotações que a equipe de IA usa como base (missão, regras, público, tom de voz etc.). Sem 'chave' lista só os títulos; com 'chave' mostra o texto inteiro.",
    inputSchema: { type: "object", properties: { chave: { type: "string" } }, additionalProperties: false },
    annotations: { title: "Cérebro da empresa", readOnlyHint: true },
    async run(_k: unknown, a: any) {
      const { data } = await sb.from("escritorio_cerebro").select("chave, titulo, conteudo, updated_at").order("ordem")
      if (!a.chave) return { itens: (data ?? []).map((c: any) => ({ chave: c.chave, titulo: c.titulo, tamanho: String(c.conteudo ?? "").length })) }
      const c = (data ?? []).find((x: any) => x.chave === a.chave)
      if (!c) throw new ErroUso("Não achei essa chave. Liste sem 'chave' pra ver as disponíveis.")
      return { chave: c.chave, titulo: c.titulo, conteudo: corta(c.conteudo, 8000), atualizado_em: quando(c.updated_at) }
    },
  },
]

const VERSOES = ["2025-11-25", "2025-06-18", "2025-03-26"]

async function atender(m: any) {
  const ok = (result: unknown) => ({ jsonrpc: "2.0", id: m.id, result })
  const erro = (code: number, message: string) => ({ jsonrpc: "2.0", id: m?.id ?? null, error: { code, message } })
  if (!m || m.jsonrpc !== "2.0" || typeof m.method !== "string") return erro(-32600, "Invalid Request")
  if (m.id === undefined) return null
  if (m.method === "initialize") {
    const pedida = m.params?.protocolVersion
    return ok({
      protocolVersion: VERSOES.includes(pedida) ? pedida : VERSOES[0],
      capabilities: { tools: {} },
      serverInfo: { name: "fwc-admin", title: "FWC Gestão", version: "1.0.0" },
      instructions: "Você ajuda o Wilde, dono da plataforma FWC Inter, a tocar a empresa. Por enquanto cuida do Escritório: a equipe de funcionários de IA (Helena, Estela, Bruno, Lara, Caio, Mila, Vitor, Diego, Carla, Nina, Fábio, Dra. Regina...) que produz conteúdo e trabalho e entrega tudo numa Caixa de aprovação. " +
        "Comece por escritorio_resumo. Pra ajudar a decidir, leia a tarefa inteira (escritorio_ver_tarefa) e dê sua opinião curta. NUNCA aprove, recuse ou arquive sem o Wilde mandar, e uma tarefa por vez. Datas no fuso de Brasília.",
    })
  }
  if (m.method === "ping") return ok({})
  if (m.method === "tools/list") return ok({ tools: FERRAMENTAS.map(({ run, ...t }) => t) })
  if (m.method === "tools/call") {
    const f = FERRAMENTAS.find((x) => x.name === m.params?.name)
    if (!f) return erro(-32602, "Ferramenta desconhecida")
    try {
      const r = await f.run(null, m.params.arguments || {})
      return ok({ content: [{ type: "text", text: JSON.stringify(r) }] })
    } catch (e) {
      if (!(e instanceof ErroUso)) console.error("[muse-admin]", f.name, (e as Error)?.message)
      const texto = e instanceof ErroUso ? e.message : "Erro no sistema. Tente de novo em instantes."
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

async function telaAcao(req: Request, body: any) {
  if (!(await superAdminDe(req))) return json({ error: "Só o Super ADM." }, 403)
  const endereco = `${SUPABASE_URL}/functions/v1/muse-admin`
  if (body.action === "situacao") {
    const { data } = await sb.from("muse_admin_chaves").select("id, criada_em, usada_em").is("revogada_em", null).order("criada_em", { ascending: false }).limit(1)
    return json({ endereco, conexao: data?.[0] ?? null })
  }
  if (body.action === "gerar") {
    await sb.from("muse_admin_chaves").update({ revogada_em: new Date().toISOString() }).is("revogada_em", null)
    const chave = segredo("fwca_")
    const { error } = await sb.from("muse_admin_chaves").insert({ chave_hash: await sha256Hex(chave) })
    if (error) return json({ error: error.message }, 500)
    return json({ ok: true, chave, endereco })
  }
  if (body.action === "revogar") {
    await sb.from("muse_admin_chaves").update({ revogada_em: new Date().toISOString() }).is("revogada_em", null)
    return json({ ok: true })
  }
  return json({ error: "Ação desconhecida." }, 400)
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS })
  if (req.method !== "POST") return json({ error: "Use POST" }, 405)
  let body: any
  try { body = await req.json() } catch { return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400) }

  if (body && typeof body.action === "string") return await telaAcao(req, body)

  const chave = (req.headers.get("Authorization") ?? "").match(/^Bearer\s+(\S+)$/i)?.[1]
  const hash = chave ? await sha256Hex(chave) : null
  const { data: k } = hash
    ? await sb.from("muse_admin_chaves").select("id, usada_em").eq("chave_hash", hash).is("revogada_em", null).maybeSingle()
    : { data: null }
  if (!k) return new Response(JSON.stringify({ error: "Chave inválida" }), { status: 401, headers: { ...CORS, "Content-Type": "application/json", "WWW-Authenticate": "Bearer" } })
  if (!k.usada_em || Date.now() - Date.parse(k.usada_em) > 60000) {
    await sb.from("muse_admin_chaves").update({ usada_em: new Date().toISOString() }).eq("id", k.id)
  }
  if (Array.isArray(body)) return json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Lote não suportado" } }, 400)
  const r = await atender(body)
  return r ? json(r) : new Response(null, { status: 202, headers: CORS })
})
