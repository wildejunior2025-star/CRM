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

const semAcento = (x: unknown) => String(x ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim()
const slugDe = (x: string) => semAcento(x).replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 50) || "loja"
const escLike = (x: string) => x.replace(/[%_\\]/g, (c) => "\\" + c)

async function acharLoja(ref?: string) {
  const r = String(ref ?? "").trim()
  if (!r) throw new ErroUso("Diga qual loja (nome ou parte do nome).")
  if (UUID.test(r)) {
    const { data } = await sb.from("empresas").select("id, nome").eq("id", r).maybeSingle()
    if (!data) throw new ErroUso("Loja não encontrada.")
    return data as { id: string; nome: string }
  }
  const { data } = await sb.from("empresas").select("id, nome").ilike("nome", `%${escLike(r)}%`).order("nome").limit(8)
  const lista = (data ?? []) as { id: string; nome: string }[]
  const exata = lista.filter((l) => semAcento(l.nome) === semAcento(r))
  if (exata.length === 1) return exata[0]
  if (lista.length === 1) return lista[0]
  throw new ErroUso(lista.length
    ? `Mais de uma loja combina: ${lista.map((l) => l.nome).join(", ")}. Diga qual.`
    : "Não achei nenhuma loja com esse nome. Use loja_buscar.")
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
  },,
  {
    name: "loja_buscar",
    description: "Procura lojas da plataforma pelo nome. Mostra id, slug, situação (trial/ativo...), e-mail do dono e se está aberta pra pedidos online.",
    inputSchema: { type: "object", properties: { busca: { type: "string", description: "Parte do nome. Vazio = as 15 mais recentes." } }, additionalProperties: false },
    annotations: { title: "Buscar loja", readOnlyHint: true },
    async run(_k: unknown, a: any) {
      const q = String(a.busca ?? "").trim()
      let qb = sb.from("empresas").select("id, nome, slug, status, plano, trial_fim, email_contato, delivery_ativo, created_at")
      qb = q ? qb.ilike("nome", `%${escLike(q)}%`).order("nome") : qb.order("created_at", { ascending: false })
      const { data } = await qb.limit(15)
      return { lojas: (data ?? []).map((e: any) => ({ ...e, created_at: quando(e.created_at) })) }
    },
  },
  {
    name: "loja_criar",
    description: "ABRE UMA LOJA NOVA na plataforma: cria o login do dono e a loja (começa em teste de 14 dias). Depois cadastre o cardápio com cardapio_adicionar. Se não mandar senha, gera uma; ela só aparece nesta resposta: repasse ao Wilde e peça pro dono trocar no primeiro acesso.",
    inputSchema: {
      type: "object",
      properties: {
        nome_loja: { type: "string" },
        dono_nome: { type: "string" },
        dono_email: { type: "string", description: "E-mail do dono (será o login)." },
        telefone: { type: "string", description: "WhatsApp/telefone da loja com DDD. Opcional." },
        senha: { type: "string", description: "Opcional, mínimo 6 caracteres. Sem isso, gera uma." },
      },
      required: ["nome_loja", "dono_nome", "dono_email"], additionalProperties: false,
    },
    annotations: { title: "Criar loja", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    async run(_k: unknown, a: any) {
      const nome = String(a.nome_loja ?? "").replace(/\s+/g, " ").trim()
      const dono = String(a.dono_nome ?? "").replace(/\s+/g, " ").trim()
      const email = String(a.dono_email ?? "").trim().toLowerCase()
      if (nome.length < 2 || nome.length > 80) throw new ErroUso("Nome da loja inválido (2 a 80 letras).")
      if (!dono) throw new ErroUso("Falta o nome do dono.")
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new ErroUso("E-mail do dono inválido.")
      const { data: jaEmail } = await sb.from("profiles").select("id").ilike("email", escLike(email)).limit(1)
      if (jaEmail?.length) throw new ErroUso("Já existe um login com esse e-mail. Use outro ou veja loja_buscar.")
      const { data: jaNome } = await sb.from("empresas").select("id, nome").ilike("nome", escLike(nome)).limit(1)
      if (jaNome?.length) throw new ErroUso(`Já existe uma loja chamada "${jaNome[0].nome}". Confirme com o Wilde se é outra mesmo e use um nome diferente.`)
      const tel = String(a.telefone ?? "").replace(/\D/g, "")
      let senha = String(a.senha ?? "")
      if (senha && senha.length < 6) throw new ErroUso("A senha precisa ter pelo menos 6 caracteres.")
      const gerada = !senha
      if (gerada) {
        const b = crypto.getRandomValues(new Uint8Array(8))
        senha = [...b].map((x) => "abcdefghjkmnpqrstuvwxyz23456789"[x % 31]).join("")
      }
      const { data: u, error } = await sb.auth.admin.createUser({
        email, password: senha, email_confirm: true,
        user_metadata: { nome: dono, tipo_cadastro: "empresa", nome_empresa: nome, ...(tel ? { telefone: tel } : {}) },
      })
      if (error || !u?.user) throw new Error(error?.message ?? "não criou o usuário")
      const { data: perfil } = await sb.from("profiles").select("empresa_id").eq("id", u.user.id).maybeSingle()
      if (!perfil?.empresa_id) throw new Error("usuário criado mas a loja não apareceu")
      // slug limpo e único
      const base = slugDe(nome); let slug = base
      for (let i = 2; i < 30; i++) {
        const { data: ex } = await sb.from("empresas").select("id").eq("slug", slug).neq("id", perfil.empresa_id).limit(1)
        if (!ex?.length) break
        slug = `${base}-${i}`
      }
      await sb.from("empresas").update({ slug }).eq("id", perfil.empresa_id)
      await sb.from("muse_loja_log").insert({ empresa_id: perfil.empresa_id, acao: "admin:loja_criar", antes: null, depois: { nome, slug, dono_email: email } })
      return {
        situacao: "criada", loja: nome, empresa_id: perfil.empresa_id, slug, login_email: email,
        ...(gerada ? { senha_inicial: senha } : { senha: "a que você mandou" }),
        plano: "teste de 14 dias",
        proximos_passos: "Cadastrar o cardápio (cardapio_adicionar). Endereço, horário, taxa de entrega e impressora ainda são pelo gestor da loja.",
      }
    },
  },
  {
    name: "cardapio_adicionar",
    description: "Cadastra VÁRIOS itens de cardápio de uma vez numa loja (até 80 por chamada), já criando as categorias que faltarem. Serve pra montar o cardápio a partir de foto ou lista: leia tudo, confira os preços com o Wilde se algo estiver ilegível, e mande. Produto com nome idêntico a um que já existe na loja é pulado (nome parecido entra). Sem controle de estoque. Mostra o que criou e o que pulou.",
    inputSchema: {
      type: "object",
      properties: {
        loja: { type: "string", description: "Nome ou id da loja." },
        itens: {
          type: "array", maxItems: 80,
          items: {
            type: "object",
            properties: {
              categoria: { type: "string", description: "Ex.: Hambúrgueres, Bebidas, Porções." },
              nome: { type: "string" },
              preco: { type: "number", description: "Em reais." },
              descricao: { type: "string", description: "Opcional: ingredientes etc." },
            },
            required: ["categoria", "nome", "preco"], additionalProperties: false,
          },
        },
      },
      required: ["loja", "itens"], additionalProperties: false,
    },
    annotations: { title: "Adicionar itens ao cardápio", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    async run(_k: unknown, a: any) {
      const l = await acharLoja(a.loja)
      const itens = Array.isArray(a.itens) ? a.itens : []
      if (!itens.length) throw new ErroUso("Mande ao menos um item.")
      if (itens.length > 80) throw new ErroUso("No máximo 80 itens por vez. Mande em partes.")
      const { data: cats } = await sb.from("categorias").select("id, nome, ordem").eq("empresa_id", l.id)
      const catPorNome = new Map<string, string>((cats ?? []).map((c: any) => [semAcento(c.nome), c.nome]))
      let prox = Math.max(0, ...(cats ?? []).map((c: any) => Number(c.ordem) || 0)) + 1
      const { data: jaTem } = await sb.from("produtos").select("nome").eq("empresa_id", l.id).is("arquivado_em", null).limit(3000)
      const nomesExistentes = new Set((jaTem ?? []).map((p: any) => semAcento(p.nome)))
      const novasCats: string[] = [], criar: any[] = [], pulados: string[] = [], invalidos: string[] = []
      for (const it of itens) {
        const nome = String(it.nome ?? "").replace(/\s+/g, " ").trim()
        const catTxt = String(it.categoria ?? "").replace(/\s+/g, " ").trim()
        const preco = Math.round(Number(it.preco) * 100) / 100
        if (!nome || nome.length > 120 || !catTxt || !Number.isFinite(preco) || preco <= 0 || preco > 10000) { invalidos.push(nome || "(sem nome)"); continue }
        if (nomesExistentes.has(semAcento(nome))) { pulados.push(nome); continue }
        nomesExistentes.add(semAcento(nome))
        let catNome = catPorNome.get(semAcento(catTxt))
        if (!catNome) {
          catNome = catTxt
          catPorNome.set(semAcento(catTxt), catTxt)
          novasCats.push(catTxt)
          const { error } = await sb.from("categorias").insert({ empresa_id: l.id, nome: catTxt, ordem: prox++ })
          if (error) throw new Error(error.message)
        }
        criar.push({
          empresa_id: l.id, nome, categoria: catNome, preco_venda: preco, preco_app: 0, controla_estoque: false,
          ...(it.descricao ? { descricao: String(it.descricao).trim().slice(0, 500) } : {}),
        })
      }
      if (criar.length) {
        const { error } = await sb.from("produtos").insert(criar)
        if (error) throw new Error(error.message)
      }
      await sb.from("muse_loja_log").insert({ empresa_id: l.id, acao: "admin:cardapio_adicionar", antes: null, depois: { criados: criar.length, categorias_novas: novasCats, pulados: pulados.length } })
      return {
        loja: l.nome, itens_criados: criar.length, categorias_novas: novasCats,
        ...(pulados.length ? { pulados_por_ja_existir: pulados } : {}),
        ...(invalidos.length ? { ignorados_por_dado_invalido: invalidos, aviso: "Esses ficaram sem preço válido ou sem nome: confirme com o Wilde e mande de novo." } : {}),
        aviso_fotos: "Os itens entram sem foto. O setor de impressão das categorias novas começa como 'salão': ajuste no gestor da loja se for cozinha.",
      }
    },
  }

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
      instructions: "Você ajuda o Wilde, dono da plataforma FWC Inter, a tocar a empresa. Cuida de duas frentes. (1) Abrir loja: loja_buscar, loja_criar e cardapio_adicionar (monte o cardápio lendo a foto ou lista que o Wilde mandar; confira preços duvidosos antes). Nunca crie loja sem o Wilde pedir e confirmar nome, dono e e-mail. (2) Escritório: a equipe de funcionários de IA (Helena, Estela, Bruno, Lara, Caio, Mila, Vitor, Diego, Carla, Nina, Fábio, Dra. Regina...) que produz conteúdo e trabalho e entrega tudo numa Caixa de aprovação. " +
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
