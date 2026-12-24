// Escritório FWC — os funcionários de IA trabalhando.
//
// Cada agente (tabela escritorio_agentes) é um especialista de um setor. Todos
// leem o mesmo "cérebro" (escritorio_cerebro) e entregam trabalho que fica
// esperando a aprovação do Wilde. A Helena é a CEO: todo dia às 7h ela lê a
// meta do mês, vê como está cada setor, distribui as obrigações extras e cobra
// quem está parado.
//
// Ações:
//   conversar {agente_id, mensagem}  → o Wilde fala com o funcionário (síncrono)
//   executar  {tarefa_id}            → o funcionário trabalha na tarefa (em segundo plano)
//   planejar  {}                     → a Helena reúne o time agora (em segundo plano)
//   rotina    {}                     → cron das 7h: rotina fixa + plano da CEO
//   fila      {}                     → cron de 10 em 10 min: quem tem tarefa na fila trabalha
//
// Segurança: conversar/executar/planejar exigem login de super admin. rotina e
// fila não recebem nada de fora — só processam o que já está no banco, uma vez
// por dia (rotina) e respeitando o limite de gasto do mês (escritorio_config).

import { createClient } from "https://esm.sh/@supabase/supabase-js@2"

const ANTHROPIC_API_KEY = Deno.env.get("ANTHROPIC_API_KEY") ?? ""
const SUPABASE_URL      = Deno.env.get("SUPABASE_URL") ?? ""
const SERVICE_KEY       = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? ""

const MODELO = "claude-opus-5-5"
// Preço por milhão de tokens (US$) — Claude Opus 5.5
const PRECO = { in: 4, out: 20, cacheW: 5, cacheR: 0.2 }
const MAX_PARALELO = 3

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
}
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } })

const db = createClient(SUPABASE_URL, SERVICE_KEY)

// ---------------------------------------------------------------- utilidades
function hojeSP() {
  const agora = new Date()
  const data = agora.toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" }) // AAAA-MM-DD
  const dia = new Date(data + "T12:00:00Z").getUTCDay() // 0=domingo
  const br = agora.toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo", weekday: "long", day: "2-digit", month: "2-digit", year: "numeric" })
  return { data, dia, br }
}

function emSegundoPlano(p: Promise<unknown>) {
  const tarefa = p.catch(e => console.error("[escritorio] segundo plano", e))
  // @ts-ignore EdgeRuntime existe no Supabase
  if (typeof EdgeRuntime !== "undefined") EdgeRuntime.waitUntil(tarefa)
}

async function gastoMes(): Promise<number> {
  const { data } = await db.rpc("escritorio_gasto_mes")
  return Number(data ?? 0)
}

async function config() {
  const { data } = await db.from("escritorio_config").select("*").eq("id", 1).single()
  return data
}

async function dentroDoLimite(): Promise<boolean> {
  const [c, g] = await Promise.all([config(), gastoMes()])
  return g < Number(c?.limite_mensal_usd ?? 40)
}

// ---------------------------------------------------------------- Claude
type Uso = { custo: number; tin: number; tout: number }

async function claude(opts: {
  system: any[]
  messages: any[]
  effort: "low" | "medium" | "high"
  schema?: Record<string, unknown>
  maxTokens?: number
}): Promise<{ texto: string; uso: Uso }> {
  if (!ANTHROPIC_API_KEY) throw new Error("IA não configurada (falta ANTHROPIC_API_KEY).")
  const output_config: Record<string, unknown> = { effort: opts.effort }
  if (opts.schema) output_config.format = { type: "json_schema", schema: opts.schema }

  const resp = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01",
      // Se o modelo principal recusar um pedido, a própria API tenta de novo
      // num modelo de reserva em vez de devolver nada.
      "anthropic-beta": "server-side-fallback-2026-07-01",
    },
    body: JSON.stringify({
      model: MODELO,
      max_tokens: opts.maxTokens ?? 16000,
      system: opts.system,
      messages: opts.messages,
      output_config,
      fallbacks: "default",
    }),
  })
  if (!resp.ok) {
    const detalhe = await resp.text()
    console.error("[escritorio] anthropic", resp.status, detalhe)
    throw new Error(`A IA não respondeu (erro ${resp.status}).`)
  }
  const data = await resp.json()
  const u = data?.usage ?? {}
  const tin = Number(u.input_tokens ?? 0), tout = Number(u.output_tokens ?? 0)
  const cw = Number(u.cache_creation_input_tokens ?? 0), cr = Number(u.cache_read_input_tokens ?? 0)
  const custo = (tin * PRECO.in + tout * PRECO.out + cw * PRECO.cacheW + cr * PRECO.cacheR) / 1_000_000
  const uso = { custo, tin: tin + cw + cr, tout }

  if (data?.stop_reason === "refusal") {
    throw Object.assign(new Error("A IA se recusou a fazer este pedido. Reescreva o pedido de outro jeito."), { uso })
  }
  const texto = (data?.content ?? []).filter((b: any) => b?.type === "text").map((b: any) => b.text).join("").trim()
  if (data?.stop_reason === "max_tokens") console.warn("[escritorio] resposta cortada no limite de tokens")
  return { texto, uso }
}

// ---------------------------------------------------------------- contexto
async function cerebroTexto(): Promise<string> {
  const { data } = await db.from("escritorio_cerebro").select("titulo, conteudo").order("ordem")
  return (data ?? []).map(c => `## ${c.titulo}\n${c.conteudo}`).join("\n\n")
}

async function timeTexto(): Promise<string> {
  const { data } = await db.from("escritorio_agentes").select("id, nome, cargo, sala, tipo, resumo, rotina_texto")
    .eq("ativo", true).order("ordem")
  return (data ?? []).filter(a => a.tipo === "ia")
    .map(a => `- ${a.nome} (id: ${a.id}) — ${a.cargo}, setor ${a.sala}. ${a.resumo} Rotina: ${a.rotina_texto}`)
    .join("\n")
}

// A parte fixa do prompt vem primeiro e é igual para todos: fica em cache e
// as chamadas seguintes do dia custam bem menos.
async function systemBase(agente: any) {
  const [cerebro, time] = await Promise.all([cerebroTexto(), timeTexto()])
  const fixo = `Você trabalha no Escritório FWC, a equipe de funcionários de IA da FWC Inter. \
Cada funcionário cuida de um setor, como numa empresa grande. O dono é o Wilde; a CEO é a Helena.

# O CÉREBRO DA EMPRESA (o que todos precisam saber)
${cerebro}

# O TIME
${time}

# COMO TODOS TRABALHAM
- Português do Brasil, simples e direto. O Wilde lê pelo celular.
- Entregue pronto para usar (texto final), em markdown simples: títulos com ##, listas com -, negrito com **.
- Nada é publicado, enviado a cliente ou gasto sem aprovação do Wilde.
- Nunca invente números, clientes, depoimentos ou resultados.
- Se faltar informação, faça o melhor possível e termine com "## O que preciso de você".`
  const { br } = hojeSP()
  const meta = (await config())?.meta_do_mes || "(sem meta definida)"
  return [
    { type: "text", text: fixo, cache_control: { type: "ephemeral" } },
    { type: "text", text: `# VOCÊ\nVocê é ${agente.nome}, ${agente.cargo}.\n${agente.resumo ?? ""}\n\n${agente.instrucoes ?? ""}\n\n# HOJE\n${br}\nMeta do mês definida pelo Wilde: ${meta}` },
  ]
}

const SP_DATA = (ts: string) => new Date(ts).toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo" })

async function dadosReais(tipo: string | null): Promise<string> {
  if (!tipo) return ""
  try {
    if (tipo === "clientes" || tipo === "financeiro") {
      const { data } = await db.from("empresas")
        .select("nome, status, plano, valor_mensalidade, trial_fim, vencimento, created_at, last_heartbeat_at, cidade")
        .order("nome")
      const linhas = (data ?? []).map(e => {
        const uso = e.last_heartbeat_at ? `último uso ${SP_DATA(e.last_heartbeat_at)}` : "nunca abriu o gestor"
        return `- ${e.nome} | status: ${e.status ?? "-"} | plano: ${e.plano ?? "-"} | mensalidade: ${e.valor_mensalidade ?? "-"} | teste até: ${e.trial_fim ? SP_DATA(e.trial_fim) : "-"} | vencimento: ${e.vencimento ? SP_DATA(e.vencimento) : "-"} | cliente desde ${SP_DATA(e.created_at)} | ${uso} | ${e.cidade ?? ""}`
      })
      let extra = ""
      if (tipo === "financeiro") {
        const [g, c] = await Promise.all([gastoMes(), config()])
        extra = `\nGasto do Escritório de IA neste mês: US$ ${g.toFixed(2)} (limite US$ ${Number(c?.limite_mensal_usd ?? 40).toFixed(2)}).`
      }
      return `# DADOS REAIS DO SISTEMA (lojas cadastradas)\nObs.: pode haver lojas de teste do próprio Wilde e lojas que já saíram; trate com cuidado.\n${linhas.join("\n")}${extra}`
    }
    if (tipo === "duvidas") {
      const desde = new Date(Date.now() - 14 * 86400_000).toISOString()
      const { data } = await db.from("assistente_conversas").select("pergunta, created_at")
        .gte("created_at", desde).order("created_at", { ascending: false }).limit(200)
      const linhas = (data ?? []).map(d => `- (${SP_DATA(d.created_at)}) ${String(d.pergunta ?? "").slice(0, 300)}`)
      return `# PERGUNTAS DOS LOJISTAS AO ROBÔ DE AJUDA (últimos 14 dias)\n${linhas.join("\n") || "(nenhuma pergunta no período)"}`
    }
    if (tipo === "tarefas") return await andamentoTexto()
  } catch (e) {
    console.error("[escritorio] dados", e)
    return "(não consegui ler os dados do sistema agora)"
  }
  return ""
}

async function andamentoTexto(): Promise<string> {
  const desde = new Date(Date.now() - 7 * 86400_000).toISOString()
  const [{ data: ag }, { data: ts }] = await Promise.all([
    db.from("escritorio_agentes").select("id, nome, cargo, tipo").eq("ativo", true).order("ordem"),
    db.from("escritorio_tarefas").select("agente_id, titulo, status, origem, created_at, entregue_em, erro")
      .or(`created_at.gte.${desde},status.in.(fila,trabalhando,aprovacao,erro)`)
      .order("created_at", { ascending: false }).limit(300),
  ])
  const ROTULO: Record<string, string> = { fila: "na fila", trabalhando: "trabalhando", aprovacao: "esperando aprovação do Wilde", aprovado: "aprovado", erro: "deu erro", arquivado: "arquivado" }
  return "# ANDAMENTO DE CADA SETOR (últimos 7 dias + pendências)\n" + (ag ?? []).filter(a => a.tipo === "ia" && a.id !== "helena").map(a => {
    const minhas = (ts ?? []).filter(t => t.agente_id === a.id)
    const itens = minhas.slice(0, 6).map(t => `   - ${t.titulo} → ${ROTULO[t.status] ?? t.status} (criada ${SP_DATA(t.created_at)})${t.erro ? ` erro: ${t.erro}` : ""}`)
    return `- ${a.nome} (${a.cargo}): ${minhas.length} tarefa(s)\n${itens.join("\n") || "   - nada na semana"}`
  }).join("\n")
}

// Entregas recentes do mesmo setor: o roteirista vê o calendário da Estela etc.
async function entregasDoSetor(agente: any): Promise<string> {
  const { data: colegas } = await db.from("escritorio_agentes").select("id, nome").eq("sala", agente.sala)
  const ids = (colegas ?? []).map(c => c.id).filter(id => id !== agente.id)
  if (!ids.length) return ""
  const desde = new Date(Date.now() - 7 * 86400_000).toISOString()
  const { data } = await db.from("escritorio_tarefas").select("agente_id, titulo, resultado, entregue_em")
    .in("agente_id", ids).in("status", ["aprovacao", "aprovado"]).gte("created_at", desde)
    .order("entregue_em", { ascending: false }).limit(3)
  if (!data?.length) return ""
  const nome = Object.fromEntries((colegas ?? []).map(c => [c.id, c.nome]))
  return "# ENTREGAS RECENTES DOS COLEGAS DO SEU SETOR (para seguir a mesma linha)\n" +
    data.map(t => `## ${nome[t.agente_id]} — ${t.titulo}\n${String(t.resultado ?? "").slice(0, 2500)}`).join("\n\n")
}

// ---------------------------------------------------------------- trabalhar
async function pegarTarefa(id: string) {
  const { data } = await db.from("escritorio_tarefas")
    .update({ status: "trabalhando", iniciado_em: new Date().toISOString(), erro: null, updated_at: new Date().toISOString() })
    .eq("id", id).eq("status", "fila").select("*").maybeSingle()
  return data
}

async function trabalhar(t: any) {
  const { data: agente } = await db.from("escritorio_agentes").select("*").eq("id", t.agente_id).single()
  try {
    if (!(await dentroDoLimite())) {
      await db.from("escritorio_tarefas").update({ status: "fila", erro: "Limite de gasto do mês atingido. Aumente o limite para continuar.", updated_at: new Date().toISOString() }).eq("id", t.id)
      return
    }
    const [system, dados, setor] = await Promise.all([systemBase(agente), dadosReais(agente.usa_dados), entregasDoSetor(agente)])
    let pedido = `# SUA TAREFA: ${t.titulo}\n${t.pedido}`
    if (t.feedback && t.resultado) {
      pedido += `\n\n# VOCÊ JÁ ENTREGOU ISTO ANTES\n${t.resultado}\n\n# O WILDE PEDIU PARA REFAZER ASSIM\n${t.feedback}\nRefaça a entrega inteira levando o pedido em conta.`
    }
    const conteudo = [dados, setor, pedido].filter(Boolean).join("\n\n")
    const { texto, uso } = await claude({ system, messages: [{ role: "user", content: conteudo }], effort: "medium" })
    await db.from("escritorio_tarefas").update({
      status: "aprovacao", resultado: texto || "(entrega vazia)", entregue_em: new Date().toISOString(),
      custo_usd: Number(t.custo_usd ?? 0) + uso.custo, tokens_in: Number(t.tokens_in ?? 0) + uso.tin,
      tokens_out: Number(t.tokens_out ?? 0) + uso.tout, tentativas: Number(t.tentativas ?? 0) + 1,
      updated_at: new Date().toISOString(),
    }).eq("id", t.id)
  } catch (e: any) {
    const uso: Uso | undefined = e?.uso
    await db.from("escritorio_tarefas").update({
      status: "erro", erro: String(e?.message ?? e).slice(0, 500), tentativas: Number(t.tentativas ?? 0) + 1,
      custo_usd: Number(t.custo_usd ?? 0) + (uso?.custo ?? 0), updated_at: new Date().toISOString(),
    }).eq("id", t.id)
  }
}

async function processarFila() {
  // Quem ficou "trabalhando" mais de 20 min caiu no meio do caminho: volta pra fila.
  const limite = new Date(Date.now() - 20 * 60_000).toISOString()
  await db.from("escritorio_tarefas").update({ status: "fila", updated_at: new Date().toISOString() })
    .eq("status", "trabalhando").lt("iniciado_em", limite).lt("tentativas", 3)
  await db.from("escritorio_tarefas").update({ status: "erro", erro: "Travou 3 vezes. Tente de novo mais tarde.", updated_at: new Date().toISOString() })
    .eq("status", "trabalhando").lt("iniciado_em", limite).gte("tentativas", 3)

  if (!(await dentroDoLimite())) return 0
  // Se o limite foi aumentado, o que tinha parado por limite volta a andar
  await db.from("escritorio_tarefas").update({ erro: null }).eq("status", "fila").like("erro", "Limite%")

  const { data: fila } = await db.from("escritorio_tarefas").select("id")
    .eq("status", "fila").is("erro", null).order("created_at").limit(MAX_PARALELO)
  if (!fila?.length) return 0
  const pegas = (await Promise.all(fila.map(f => pegarTarefa(f.id)))).filter(Boolean)
  await Promise.all(pegas.map(trabalhar))
  return pegas.length
}

// ---------------------------------------------------------------- a CEO
const IDS_TIME = ["estela", "bruno", "lara", "caio", "mila", "vitor", "diego", "carla", "nina", "fabio", "regina"]

async function planoDaCeo(origem: "rotina" | "voce") {
  if (!(await dentroDoLimite())) return
  const { data: helena } = await db.from("escritorio_agentes").select("*").eq("id", "helena").single()
  const { data: ativos } = await db.from("escritorio_agentes").select("id").eq("ativo", true).eq("tipo", "ia")
  const permitidos = IDS_TIME.filter(id => (ativos ?? []).some(a => a.id === id))
  const { dia, br } = hojeSP()
  const sabado = dia === 6

  const [system, andamento] = await Promise.all([systemBase(helena), andamentoTexto()])
  const { data: rotinaHoje } = await db.from("escritorio_agentes").select("nome, rotina_titulo, rotina_dias")
    .eq("tipo", "ia").eq("ativo", true).not("rotina_titulo", "is", null)
  const fixas = (rotinaHoje ?? []).filter(a => (a.rotina_dias ?? []).includes(dia)).map(a => `- ${a.nome}: ${a.rotina_titulo}`).join("\n") || "- (ninguém tem rotina fixa hoje)"

  const pedido = `${andamento}

# ROTINA FIXA QUE JÁ VAI SER FEITA HOJE (não repita)
${fixas}

# SUA TAREFA AGORA (${br})
Reúna o time como CEO:
1. Defina as obrigações EXTRAS de hoje: no máximo 4 tarefas novas, só se ajudarem a meta do mês e não repetirem a rotina fixa. Pode ser zero. Cada uma com título curto e um pedido claro e completo (o funcionário só vai ler o pedido).
2. Liste as cobranças: quem está atrasado, com erro ou com entrega parada, e o que você exige de cada um.
3. Escreva o resumo para o Wilde: o que foi feito, o que ele precisa aprovar hoje e qual decisão é só dele.
4. Escreva uma lição curta de gestão para o Wilde (ele está aprendendo a comandar uma empresa com setores), ligada ao que aconteceu.${sabado ? "\n5. Hoje é sábado: faça também o BALANÇO DA SEMANA no resumo (o que cada setor entregou, o que melhorar, foco da próxima semana)." : ""}`

  const schema = {
    type: "object",
    additionalProperties: false,
    required: ["resumo_para_wilde", "cobrancas", "obrigacoes", "licao"],
    properties: {
      resumo_para_wilde: { type: "string" },
      cobrancas: {
        type: "array",
        items: { type: "object", additionalProperties: false, required: ["agente_id", "cobranca"],
          properties: { agente_id: { type: "string", enum: permitidos }, cobranca: { type: "string" } } },
      },
      obrigacoes: {
        type: "array",
        items: { type: "object", additionalProperties: false, required: ["agente_id", "titulo", "pedido"],
          properties: { agente_id: { type: "string", enum: permitidos }, titulo: { type: "string" }, pedido: { type: "string" } } },
      },
      licao: { type: "string" },
    },
  }

  const { data: tarefa } = await db.from("escritorio_tarefas").insert({
    agente_id: "helena", titulo: sabado ? `Balanço da semana — ${SP_DATA(new Date().toISOString())}` : `Plano do dia — ${SP_DATA(new Date().toISOString())}`,
    pedido: "Reunir o time, distribuir as obrigações, cobrar pendências e resumir para o Wilde.",
    origem, status: "trabalhando", iniciado_em: new Date().toISOString(),
  }).select("*").single()

  try {
    const { texto, uso } = await claude({ system, messages: [{ role: "user", content: pedido }], effort: "medium", schema })
    const plano = JSON.parse(texto)
    const nomes = Object.fromEntries(((await db.from("escritorio_agentes").select("id, nome")).data ?? []).map(a => [a.id, a.nome]))

    const novas = (plano.obrigacoes ?? []).slice(0, 4).filter((o: any) => permitidos.includes(o.agente_id))
    if (novas.length) {
      await db.from("escritorio_tarefas").insert(novas.map((o: any) => ({
        agente_id: o.agente_id, titulo: String(o.titulo).slice(0, 200), pedido: String(o.pedido), origem: "helena",
      })))
    }
    // Cobrança vira ação: tarefa com erro volta pra fila (até 3 tentativas)
    const cobrados = (plano.cobrancas ?? []).map((c: any) => c.agente_id)
    if (cobrados.length) {
      await db.from("escritorio_tarefas").update({ status: "fila", erro: null, updated_at: new Date().toISOString() })
        .in("agente_id", cobrados).eq("status", "erro").lt("tentativas", 3)
    }

    const md = [
      `## Resumo para você\n${plano.resumo_para_wilde}`,
      novas.length ? `## Obrigações extras que distribuí hoje\n${novas.map((o: any) => `- **${nomes[o.agente_id] ?? o.agente_id}:** ${o.titulo}`).join("\n")}` : "## Obrigações extras\n- Hoje ninguém precisa de tarefa além da rotina.",
      (plano.cobrancas ?? []).length ? `## Cobranças\n${plano.cobrancas.map((c: any) => `- **${nomes[c.agente_id] ?? c.agente_id}:** ${c.cobranca}`).join("\n")}` : "## Cobranças\n- Ninguém atrasado.",
      `## Lição de gestão do dia\n${plano.licao}`,
    ].join("\n\n")

    await db.from("escritorio_tarefas").update({
      status: "aprovacao", resultado: md, entregue_em: new Date().toISOString(),
      custo_usd: uso.custo, tokens_in: uso.tin, tokens_out: uso.tout, tentativas: 1, updated_at: new Date().toISOString(),
    }).eq("id", tarefa.id)
  } catch (e: any) {
    await db.from("escritorio_tarefas").update({
      status: "erro", erro: String(e?.message ?? e).slice(0, 500), custo_usd: e?.uso?.custo ?? 0, updated_at: new Date().toISOString(),
    }).eq("id", tarefa.id)
  }
}

async function rotinaDoDia() {
  const c = await config()
  if (!c?.rotina_ativa) return "rotina desligada"
  const { data: hoje, dia } = hojeSP()
  // Trava de uma vez por dia (mesmo que o cron dispare duas vezes)
  const { data: travou } = await db.from("escritorio_config")
    .update({ ultimo_planejamento: hoje, updated_at: new Date().toISOString() })
    .eq("id", 1).or(`ultimo_planejamento.is.null,ultimo_planejamento.lt.${hoje}`).select("id")
  if (!travou?.length) return "já rodou hoje"

  const { data: ag } = await db.from("escritorio_agentes").select("id, rotina_titulo, rotina_pedido, rotina_dias")
    .eq("tipo", "ia").eq("ativo", true).not("rotina_pedido", "is", null)
  const doDia = (ag ?? []).filter(a => (a.rotina_dias ?? []).includes(dia) && a.id !== "helena")
  if (doDia.length) {
    await db.from("escritorio_tarefas").insert(doDia.map(a => ({
      agente_id: a.id, titulo: a.rotina_titulo, pedido: a.rotina_pedido, origem: "rotina",
    })))
  }
  await planoDaCeo("rotina")
  // Trabalha a fila até esvaziar (o cron de 10 min pega o que sobrar)
  for (let i = 0; i < 4; i++) { if (!(await processarFila())) break }
  return "ok"
}

// ---------------------------------------------------------------- conversar
async function conversar(agenteId: string, mensagem: string) {
  if (!(await dentroDoLimite())) return { erro: "O limite de gasto do mês foi atingido. Aumente o limite na tela para continuar." }
  const { data: agente } = await db.from("escritorio_agentes").select("*").eq("id", agenteId).eq("tipo", "ia").single()
  if (!agente) return { erro: "Funcionário não encontrado." }

  const [system, { data: hist }, { data: tarefas }, dados] = await Promise.all([
    systemBase(agente),
    db.from("escritorio_mensagens").select("role, conteudo").eq("agente_id", agenteId).order("created_at", { ascending: false }).limit(20),
    db.from("escritorio_tarefas").select("titulo, status, created_at, resultado").eq("agente_id", agenteId).order("created_at", { ascending: false }).limit(5),
    agenteId === "helena" ? andamentoTexto() : Promise.resolve(""),
  ])
  const ROTULO: Record<string, string> = { fila: "na fila", trabalhando: "fazendo agora", aprovacao: "entregue, esperando aprovação", aprovado: "aprovado", erro: "deu erro", arquivado: "arquivado" }
  const minhas = (tarefas ?? []).map(t => `- ${t.titulo} → ${ROTULO[t.status] ?? t.status} (${SP_DATA(t.created_at)})${t.resultado ? `\n  Início da entrega: ${String(t.resultado).slice(0, 400).replace(/\n/g, " ")}` : ""}`).join("\n")

  system.push({ type: "text", text: `# CONVERSA COM O WILDE
O Wilde (dono) está falando com você pelo Escritório. Ele pode cobrar, tirar dúvida, pedir ajuste ou pedir trabalho novo.
Responda curto (até 8 linhas), como um funcionário competente fala com o chefe.
Se ele pedir um trabalho (algo para produzir), preencha nova_tarefa com criar=true, um título curto e o pedido completo; diga que já começou e que a entrega aparece em "Entregas" para ele aprovar. Se for só conversa, criar=false e título/pedido vazios.

# SUAS ÚLTIMAS TAREFAS
${minhas || "- nenhuma ainda"}
${dados ? "\n" + dados : ""}` })

  const historico = (hist ?? []).reverse().map(m => ({ role: m.role, content: m.conteudo }))
  const schema = {
    type: "object", additionalProperties: false, required: ["resposta", "nova_tarefa"],
    properties: {
      resposta: { type: "string" },
      nova_tarefa: { type: "object", additionalProperties: false, required: ["criar", "titulo", "pedido"],
        properties: { criar: { type: "boolean" }, titulo: { type: "string" }, pedido: { type: "string" } } },
    },
  }
  const { texto, uso } = await claude({ system, messages: [...historico, { role: "user", content: mensagem }], effort: "low", schema, maxTokens: 8000 })
  const r = JSON.parse(texto)

  await db.from("escritorio_mensagens").insert([
    { agente_id: agenteId, role: "user", conteudo: mensagem },
    { agente_id: agenteId, role: "assistant", conteudo: r.resposta, custo_usd: uso.custo },
  ])

  let tarefaId: string | null = null
  if (r.nova_tarefa?.criar && r.nova_tarefa.pedido) {
    const { data: nova } = await db.from("escritorio_tarefas").insert({
      agente_id: agenteId, titulo: String(r.nova_tarefa.titulo || "Pedido do Wilde").slice(0, 200), pedido: r.nova_tarefa.pedido, origem: "conversa",
    }).select("id").single()
    tarefaId = nova?.id ?? null
    if (tarefaId) {
      const pega = await pegarTarefa(tarefaId)
      if (pega) emSegundoPlano(trabalhar(pega))
    }
  }
  return { resposta: r.resposta, tarefa_id: tarefaId }
}

// ---------------------------------------------------------------- entrada
async function ehSuperAdmin(req: Request): Promise<boolean> {
  const token = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "")
  if (!token) return false
  const { data: u } = await db.auth.getUser(token)
  if (!u?.user) return false
  const { data: p } = await db.from("profiles").select("perfil").eq("id", u.user.id).maybeSingle()
  return p?.perfil === "super_admin"
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors })
  if (req.method !== "POST") return json({ erro: "Método não suportado." }, 405)
  try {
    const body = await req.json().catch(() => ({}))
    const acao = String(body?.acao ?? "")

    if (acao === "rotina") { emSegundoPlano(rotinaDoDia()); return json({ ok: true }) }
    if (acao === "fila") {
      const { count } = await db.from("escritorio_tarefas").select("id", { count: "exact", head: true }).in("status", ["fila", "trabalhando"])
      if (count) emSegundoPlano(processarFila())
      return json({ ok: true, pendentes: count ?? 0 })
    }

    if (!(await ehSuperAdmin(req))) return json({ erro: "Só o super admin pode usar o Escritório." }, 401)

    if (acao === "conversar") {
      const mensagem = String(body?.mensagem ?? "").trim().slice(0, 4000)
      if (!mensagem || !body?.agente_id) return json({ erro: "Escreva a mensagem." }, 400)
      return json(await conversar(String(body.agente_id), mensagem))
    }
    if (acao === "executar") {
      const t = await pegarTarefa(String(body?.tarefa_id ?? ""))
      if (!t) return json({ erro: "Essa tarefa não está na fila (talvez já esteja sendo feita)." }, 409)
      emSegundoPlano(trabalhar(t))
      return json({ ok: true })
    }
    if (acao === "planejar") {
      emSegundoPlano((async () => { await planoDaCeo("voce"); for (let i = 0; i < 3; i++) { if (!(await processarFila())) break } })())
      return json({ ok: true })
    }
    return json({ erro: "Ação desconhecida." }, 400)
  } catch (e: any) {
    console.error("[escritorio]", e)
    return json({ erro: String(e?.message ?? "Não consegui agora. Tente de novo.") }, 500)
  }
})
