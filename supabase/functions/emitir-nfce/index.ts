import { createClient } from "https://esm.sh/@supabase/supabase-js@2"

// =====================================================================
// emitir-nfce  —  Emissão de NFC-e via Focus NFe
// ---------------------------------------------------------------------
// acao: "registrar_empresa" { empresa_id, senha_certificado }
//        Cadastra/atualiza a loja no Focus com o certificado A1 (.pfx do
//        bucket) + CSC. Depois disso a loja já pode emitir.
// acao: "emitir"  { pedido_id, cpf? }
//        Monta a NFC-e a partir do pedido e envia ao Focus (síncrono).
// acao: "consultar" { nota_id | ref }
//        Reconsulta o status de uma nota no Focus.
//
// Modelo SaaS: 1 conta Focus da FWC (token no secret) e cada loja é uma
// "empresa" (CNPJ) cadastrada lá. A loja só precisa subir o A1 dela.
// Secrets: FOCUS_NFE_TOKEN_HOMOLOGACAO / FOCUS_NFE_TOKEN_PRODUCAO
// =====================================================================

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
}

const FOCUS_HOST = {
  homologacao: "https://homologacao.focusnfe.com.br",
  producao: "https://api.focusnfe.com.br",
}

// Cadastro de lojas (API de revenda): só existe no host de PRODUÇÃO e usa o
// token principal da conta FWC. Vale pros dois ambientes da loja.
const FOCUS_REVENDA = "https://api.focusnfe.com.br"

function tokenPrincipal(): string | null {
  return Deno.env.get("FOCUS_NFE_TOKEN_PRODUCAO") ?? null
}

// A LOJA SE ACHA PELO ID, NUNCA PELO CNPJ (24/10/2026)
//
// `/v2/empresas/{cnpj}` responde 404 "Empresa não encontrada" mesmo com a loja
// cadastrada e com os dois tokens prontos — aquela API só aceita o id interno.
// Era isso que fazia a Agv registrar com sucesso e, logo depois, falhar ao
// emitir pedindo pra "registrar de novo". O id vem da listagem e fica guardado
// (mig 0384); da segunda vez em diante é uma chamada direta.
async function idNoEmissor(sb: any, empresaId: string, cnpj: string, principal: string): Promise<string | null> {
  const { data: fis } = await sb.from("empresa_fiscal").select("emissor_empresa_id").eq("empresa_id", empresaId).maybeSingle()
  if (fis?.emissor_empresa_id) return String(fis.emissor_empresa_id)

  const r = await fetch(`${FOCUS_REVENDA}/v2/empresas`, { headers: { "Authorization": authHeader(principal) } })
  if (!r.ok) return null
  const d = await r.json().catch(() => null)
  const todas = Array.isArray(d) ? d : (d?.empresas ?? [])
  const achou = todas.find((e: any) => soDigitos(e?.cnpj) === cnpj)
  if (!achou?.id) return null
  await sb.from("empresa_fiscal").update({ emissor_empresa_id: String(achou.id) }).eq("empresa_id", empresaId)
  return String(achou.id)
}

// Emissão/consulta usa o token da PRÓPRIA loja (o Focus devolve um de
// homologação e um de produção). Buscamos na hora, sem guardar no banco: token
// é credencial, e credencial guardada é credencial vazada um dia.
async function tokenDaLoja(sb: any, empresaId: string, cnpj: string, ambiente: string): Promise<string | null> {
  const principal = tokenPrincipal()
  if (!principal) return null
  const id = await idNoEmissor(sb, empresaId, cnpj, principal)
  if (!id) return null
  const r = await fetch(`${FOCUS_REVENDA}/v2/empresas/${id}`, { headers: { "Authorization": authHeader(principal) } })
  if (!r.ok) return null
  const d = await r.json().catch(() => ({}))
  return (ambiente === "producao" ? d?.token_producao : d?.token_homologacao) ?? null
}

// Basic auth do Focus: token como usuário, senha vazia
function authHeader(token: string): string {
  return "Basic " + btoa(`${token}:`)
}

const soDigitos = (s: unknown) => String(s ?? "").replace(/\D/g, "")

// base64 de binário grande sem estourar a pilha
function toBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf)
  let bin = ""
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(bin)
}

// A SEFAZ aceita no máximo 120 letras na descrição do item. Quentinha com a lista
// de acompanhamentos escolhidos passa disso fácil ("Quentinha grande (Frango
// assado, Arroz com cenoura, ...)" tem 160) e a nota inteira era recusada com
// "Erro na validação do Schema XML" (Agv, 24/10/2026). Na nota vale o nome do
// PRODUTO: a lista do que veio dentro é da cozinha, não do fisco.
function descricaoDoItem(nome: string): string {
  const limpo = nome.replace(/\s+/g, " ").trim()
  if (limpo.length <= 120) return limpo
  const base = limpo.replace(/\s*\(.*$/, "").trim()
  return (base.length > 0 && base.length <= 120 ? base : limpo.slice(0, 120)).trim()
}

// ALÍQUOTA DO IBPT POR NCM (Lei 12.741/2012, 26/10/2026)
// Consulta a API De Olho no Imposto (conta da FWC) uma vez por NCM+UF e guarda
// em ibpt_aliquotas até a vigência da tabela acabar. Qualquer falha devolve null
// e a nota sai com a alíquota de reserva: imposto aproximado nunca trava venda.
// Secrets: IBPT_TOKEN, IBPT_CNPJ
async function aliquotaIbpt(sb: any, ncm: string, uf: string) {
  type R = { nacional: number; estadual: number; importado: number; municipal: number; chave: string; versao: string }
  try {
    const hoje = new Date().toISOString().slice(0, 10)
    const { data: c } = await sb.from("ibpt_aliquotas").select("*").eq("ncm", ncm).eq("uf", uf).maybeSingle()
    if (c && c.vigencia_fim && c.vigencia_fim >= hoje) {
      return { nacional: Number(c.nacional), estadual: Number(c.estadual), importado: Number(c.importado), municipal: Number(c.municipal), chave: c.chave ?? "", versao: c.versao ?? "" } as R
    }
    const token = Deno.env.get("IBPT_TOKEN"), cnpjIbpt = Deno.env.get("IBPT_CNPJ")
    if (!token || !cnpjIbpt) return null
    const q = new URLSearchParams({ token, cnpj: cnpjIbpt, codigo: ncm, uf, ex: "0", descricao: "Produto", unidadeMedida: "UN", valor: "1", gtin: "SEM GTIN" })
    const res = await fetch(`https://apidoni.ibpt.org.br/api/v1/produtos?${q}`, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(6000) })
    if (!res.ok) return null
    const d = await res.json()
    if (typeof d?.Nacional !== "number") return null
    const fim = String(d.VigenciaFim ?? "").split("/")
    await sb.from("ibpt_aliquotas").upsert({
      ncm, uf, nacional: d.Nacional, estadual: d.Estadual ?? 0, importado: d.Importado ?? 0, municipal: d.Municipal ?? 0,
      descricao: d.Descricao ?? null, chave: d.Chave ?? null, versao: d.Versao ?? null,
      vigencia_fim: fim.length === 3 ? `${fim[2]}-${fim[1]}-${fim[0]}` : null, atualizado_em: new Date().toISOString(),
    })
    return { nacional: d.Nacional, estadual: d.Estadual ?? 0, importado: d.Importado ?? 0, municipal: d.Municipal ?? 0, chave: d.Chave ?? "", versao: d.Versao ?? "" } as R
  } catch { return null }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors })
  const json = (d: unknown, s = 200) =>
    new Response(JSON.stringify(d), { status: s, headers: { ...cors, "Content-Type": "application/json" } })

  const sb = createClient(
    Deno.env.get("SUPABASE_URL") ?? "",
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
  )

  let body: any = {}
  try { body = await req.json() } catch { body = {} }
  const acao = body?.acao ?? ""

  try {
    if (acao === "diagnostico")       return json(await diagnostico(sb, body?.empresa_id))
    if (acao === "definir_serie")     return json(await definirSerie(sb, req, body?.empresa_id, body?.serie, body?.proximo_numero))
    if (acao === "registrar_empresa") return json(await registrarEmpresa(sb, body?.empresa_id, body?.senha_certificado, body?.dry_run === true))
    if (acao === "emitir")            return json(await emitir(sb, body?.pedido_id, body?.cpf, body?.comanda_id))
    if (acao === "emitir_avulsa")     return json(await emitirAvulsa(sb, req, body))
    if (acao === "simular")           return json(await simular(sb, req, body?.empresa_id, body?.itens))
    if (acao === "consultar")         return json(await consultar(sb, body?.nota_id, body?.ref))
    if (acao === "cancelar")          return json(await cancelar(sb, req, body?.nota_id, body?.justificativa))
    return json({ ok: false, error: `ação desconhecida: ${acao}` }, 400)
  } catch (e) {
    return json({ ok: false, error: String(e?.message ?? e) }, 500)
  }
})

// DIAGNOSTICO — o que o emissor sabe desta loja.
//
// Existe porque "não consegui o token desta loja" não diz NADA: pode ser a
// loja não cadastrada lá, o CNPJ consultado de um jeito que a API não aceita,
// ou o cadastro ainda em análise. Devolve o que a API respondeu SEM jamais
// devolver token — só se existe ou não.
async function diagnostico(sb: any, empresaId: string) {
  const { data: emp } = await sb.from("empresas").select("cnpj, nome").eq("id", empresaId).single()
  const cnpj = soDigitos(emp?.cnpj)
  const principal = tokenPrincipal()
  if (!principal) return { ok: false, error: "sem token principal do Focus na plataforma" }

  const porCnpj = await fetch(`${FOCUS_REVENDA}/v2/empresas/${cnpj}`, { headers: { "Authorization": authHeader(principal) } })
  const txtCnpj = await porCnpj.text()
  let achadaNaLista: any = null
  const lista = await fetch(`${FOCUS_REVENDA}/v2/empresas`, { headers: { "Authorization": authHeader(principal) } })
  const txtLista = await lista.text()
  try {
    const arr = JSON.parse(txtLista)
    const todas = Array.isArray(arr) ? arr : (arr?.empresas ?? [])
    const achou = todas.find((e: any) => soDigitos(e?.cnpj) === cnpj)
    if (achou) {
      achadaNaLista = {
        id: achou.id, nome: achou.nome, cnpj: achou.cnpj,
        habilita_nfce: achou.habilita_nfce,
        tem_token_homologacao: !!achou.token_homologacao,
        tem_token_producao: !!achou.token_producao,
      }
    } else {
      achadaNaLista = { nao_esta_na_lista: true, quantas_empresas: todas.length }
    }
  } catch { achadaNaLista = { lista_nao_e_json: txtLista.slice(0, 200) } }

  // O que o emissor guardou de CSC. Nunca devolve o codigo em si — so se ele
  // existe e qual o id, que e o bastante pra saber se o QR vai sair completo.
  let csc: any = null
  if (achadaNaLista?.id) {
    const r2 = await fetch(`${FOCUS_REVENDA}/v2/empresas/${achadaNaLista.id}`, { headers: { "Authorization": authHeader(principal) } })
    const d2 = await r2.json().catch(() => ({}))
    csc = {
      status: r2.status,
      tem_csc_homologacao: !!d2?.csc_nfce_homologacao,
      id_token_homologacao: d2?.id_token_nfce_homologacao ?? null,
      tem_csc_producao: !!d2?.csc_nfce_producao,
      id_token_producao: d2?.id_token_nfce_producao ?? null,
      habilita_nfce: d2?.habilita_nfce,
      chaves: Object.keys(d2 ?? {}).filter((k) => /csc|token|nfce/i.test(k)),
    }
  }

  return {
    ok: true, cnpj, loja: emp?.nome,
    consulta_por_cnpj: { status: porCnpj.status, corpo: txtCnpj.slice(0, 400) },
    na_lista: achadaNaLista,
    csc_no_emissor: csc,
  }
}

// DEFINIR SERIE — loja que vem de outro emissor (CDBom: serie 1 ate o 1776, 07/11/2026)
// precisa de serie nova, senao a SEFAZ recusa numero repetido (539). A serie e o proximo
// numero moram no Focus. So service_role, e RECUSA se a loja ja emitiu nota real por aqui
// (mexer no contador de loja em uso repetiria numero). Vale nos dois ambientes.
async function definirSerie(sb: any, req: Request, empresaId: string, serie: unknown, proximo: unknown) {
  const jwt = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "")
  let role = ""
  try { role = JSON.parse(atob(jwt.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))).role } catch { /* ignora */ }
  if (role !== "service_role") return { ok: false, error: "só service_role" }
  const s = Number(serie), n = Number(proximo ?? 1)
  if (!empresaId || !Number.isInteger(s) || s < 1 || s > 999 || !Number.isInteger(n) || n < 1) return { ok: false, error: "empresa_id, serie e proximo_numero inválidos" }

  const { count } = await sb.from("nfce_notas").select("id", { count: "exact", head: true })
    .eq("empresa_id", empresaId).eq("ambiente", "producao").eq("status", "autorizada")
  if ((count ?? 0) > 0) return { ok: false, error: "loja já emitiu nota de produção por aqui; não mexo no contador" }

  const { data: emp } = await sb.from("empresas").select("cnpj").eq("id", empresaId).maybeSingle()
  const token = tokenPrincipal()
  if (!emp || !token) return { ok: false, error: "empresa ou token do emissor ausente" }
  const id = await idNoEmissor(sb, empresaId, soDigitos(emp.cnpj), token)
  if (!id) return { ok: false, error: "loja não encontrada no emissor" }

  const res = await fetch(`${FOCUS_REVENDA}/v2/empresas/${id}`, {
    method: "PUT",
    headers: { "Authorization": authHeader(token), "Content-Type": "application/json" },
    body: JSON.stringify({
      serie_nfce_producao: s, proximo_numero_nfce_producao: n,
      serie_nfce_homologacao: s, proximo_numero_nfce_homologacao: n,
    }),
  })
  const txt = await res.text()
  if (!res.ok) return { ok: false, error: `Focus ${res.status}: ${txt.slice(0, 300)}` }
  await sb.from("empresa_fiscal").update({ serie: s }).eq("empresa_id", empresaId)
  let d: any = {}; try { d = JSON.parse(txt) } catch { /* ignora */ }
  return { ok: true, serie_producao: d.serie_nfce_producao, proximo_producao: d.proximo_numero_nfce_producao, serie_homologacao: d.serie_nfce_homologacao, proximo_homologacao: d.proximo_numero_nfce_homologacao }
}

// ─────────────────────────────────────────────────────────────────────
// REGISTRAR EMPRESA — sobe o A1 + CSC pro Focus (loja pronta pra emitir)
// ─────────────────────────────────────────────────────────────────────
async function registrarEmpresa(sb: any, empresaId: string, senhaCert: string, dryRun = false) {
  if (!empresaId) return { ok: false, error: "empresa_id obrigatório" }
  if (!senhaCert) return { ok: false, error: "Informe a senha do certificado" }

  const { data: emp } = await sb.from("empresas").select("*").eq("id", empresaId).maybeSingle()
  if (!emp) return { ok: false, error: "empresa não encontrada" }
  const { data: fis } = await sb.from("empresa_fiscal").select("*").eq("empresa_id", empresaId).maybeSingle()
  if (!fis) return { ok: false, error: "Preencha os dados fiscais primeiro" }
  if (!fis.certificado_ref) return { ok: false, error: "Suba o certificado A1 primeiro" }

  const cnpj = soDigitos(emp.cnpj)
  if (cnpj.length !== 14) return { ok: false, error: "CNPJ da loja inválido (confira na aba Conta)" }

  const ambiente = fis.ambiente === "producao" ? "producao" : "homologacao"
  const token = tokenPrincipal()
  if (!token) return { ok: false, error: "Token principal do Focus não configurado na plataforma" }

  // Lê o .pfx do bucket privado e converte pra base64
  const dl = await sb.storage.from("certificados-fiscais").download(fis.certificado_ref)
  if (dl.error || !dl.data) return { ok: false, error: `não consegui ler o certificado: ${dl.error?.message ?? "arquivo ausente"}` }
  const certB64 = toBase64(await dl.data.arrayBuffer())

  // O CSC E POR AMBIENTE, E OS DOIS VAO JUNTOS (24/10/2026)
  //
  // A SEFAZ emite um codigo pra homologacao e outro pra producao — na Agv os
  // quatro existem lado a lado no portal. Antes a tabela guardava um so, e o
  // cadastro levava so o do ambiente atual. As duas coisas somadas davam a
  // mesma estreia ruim: virar a chave pra producao com o campo de la vazio, e
  // a nota sair sem assinatura no QR ou ser rejeitada.
  //
  // Agora o cadastro leva os dois de uma vez. `fis.csc` fica como reserva, pras
  // lojas cadastradas antes das colunas por ambiente (mig 0383).
  const cscHomolog = fis.csc_homologacao || (ambiente !== "producao" ? fis.csc : null)
  const cscIdHomolog = fis.csc_id_homologacao || (ambiente !== "producao" ? fis.csc_id : null)
  const cscProd = fis.csc_producao || (ambiente === "producao" ? fis.csc : null)
  const cscIdProd = fis.csc_id_producao || (ambiente === "producao" ? fis.csc_id : null)

  const payload: Record<string, unknown> = {
    nome: emp.razao_social || emp.nome,
    nome_fantasia: emp.nome,
    cnpj,
    inscricao_estadual: soDigitos(fis.inscricao_estadual) || undefined,
    regime_tributario: fis.regime_tributario === "normal" ? 3 : 1, // 1=Simples, 3=Normal
    // Endereco do emitente na nota: o da loja, a nao ser que a loja emita por um CNPJ
    // cadastrado em outro endereco (mig 0459: CDBom, fabrica x loja).
    logradouro: fis.emitente_endereco || emp.endereco || undefined,
    numero: fis.emitente_numero || emp.numero || undefined,
    bairro: fis.emitente_bairro || emp.bairro || undefined,
    municipio: emp.cidade || undefined,
    uf: emp.estado || undefined,
    cep: soDigitos(fis.emitente_cep || emp.cep) || undefined,
    email: emp.email_contato || undefined,
    telefone: soDigitos(emp.telefone_contato) || undefined,
    habilita_nfce: true,
    arquivo_certificado_base64: certB64,
    senha_certificado: senhaCert,
    csc_nfce_homologacao: cscHomolog || undefined,
    id_token_nfce_homologacao: cscIdHomolog || undefined,
    csc_nfce_producao: cscProd || undefined,
    id_token_nfce_producao: cscIdProd || undefined,
  }

  const base = `${FOCUS_REVENDA}/v2/empresas`
  const dry = dryRun ? "?dry_run=1" : ""
  // Tenta criar; se já existe (CNPJ duplicado), atualiza via PUT.
  let res = await fetch(base + dry, {
    method: "POST",
    headers: { "Authorization": authHeader(token), "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  })
  let txt = await res.text()

  if (!res.ok) {
    // Já cadastrada -> atualiza. O PUT também é por ID, não por CNPJ: com o
    // CNPJ ele dá 404 e a loja ficaria com o cadastro velho pra sempre, sem
    // ninguém notar (o POST já tinha falhado por duplicidade).
    if (res.status === 422 || /existe|cadastrad/i.test(txt)) {
      const id = await idNoEmissor(sb, empresaId, cnpj, token)
      if (id) {
        res = await fetch(`${base}/${id}${dry}`, {
          method: "PUT",
          headers: { "Authorization": authHeader(token), "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        })
        txt = await res.text()
      }
    }
  }

  if (!res.ok) {
    await sb.from("empresa_fiscal").update({ ultimo_erro_fiscal: txt.slice(0, 500), focus_registrada: false }).eq("empresa_id", empresaId)
    return { ok: false, error: `Focus ${res.status}: ${txt.slice(0, 400)}` }
  }

  // Guarda o id que o emissor devolveu: é a chave de tudo depois daqui.
  const idDevolvido = (() => { try { return JSON.parse(txt)?.id } catch { return null } })()

  await sb.from("empresa_fiscal").update({
    focus_registrada: true,
    focus_registrada_em: new Date().toISOString(),
    ultimo_erro_fiscal: null,
    ...(idDevolvido ? { emissor_empresa_id: String(idDevolvido) } : {}),
  }).eq("empresa_id", empresaId)

  return { ok: true, mensagem: "Loja registrada no emissor. Já pode emitir NFC-e." }
}

// ─────────────────────────────────────────────────────────────────────
// EMITIR — monta a NFC-e do pedido e manda pro Focus (síncrono)
// ─────────────────────────────────────────────────────────────────────
const PAGAMENTO_FOCUS: Record<string, string> = {
  dinheiro: "01", credito: "03", debito: "04", cartao: "03",
  // Pra SEFAZ os dois PIX são a mesma coisa (17 = pagamento instantâneo):
  // muda só QUANDO o cliente paga, não o meio.
  pix: "17", pix_entrega: "17", online: "17", vale: "10", outro: "99",
  // Cartões de benefício (mig 0388): 11 = vale-refeição. Restaurante recebe pelo
  // lado refeição; se algum dia a loja vender mercado, o certo passa a ser 10.
  pluxee: "11", alelo: "11", vr: "11", ticket: "11",
}

// A VENDA DE MESA TAMBEM E VENDA (24/10/2026)
//
// A comanda fechada nao passa por `pedidos_delivery` — mora em `comandas` com
// os itens em `comanda_itens`. Como o resto daqui pra baixo so sabe mexer com
// pedido, a comanda e traduzida pro mesmo formato e segue o mesmo caminho: um
// jeito so de montar nota, nao dois pra manter em dia.
//
// O peso vem junto: self-service lanca quantidade fracionada (0,398 kg), e por
// isso a quantidade NAO e arredondada em lugar nenhum.
async function pedidoDaComanda(sb: any, comandaId: string) {
  const { data: c } = await sb.from("comandas").select("*").eq("id", comandaId).maybeSingle()
  if (!c) return null
  const { data: itens } = await sb.from("comanda_itens").select("*").eq("comanda_id", comandaId)
  const lista = (itens ?? []).filter((i: any) => i.status !== "cancelado")
  return {
    id: c.id,
    empresa_id: c.empresa_id,
    total: c.total,
    subtotal: c.subtotal,
    forma_pagamento: c.forma_pagamento,
    pagamentos: null,
    cliente_id: c.cliente_id ?? null,
    cliente_nome: c.nome_cliente ?? null,
    itens: lista.map((i: any) => ({
      id: i.produto_id ?? i.id,
      nome: i.nome,
      quantidade: Number(i.quantidade) || 1,
      preco: Number(i.preco_unitario) || 0,
    })),
  }
}

// NOTA AVULSA (03/12/2026, Auto Mec): quem so emite nota, sem vender pelo sistema.
// A pessoa digita as pecas no celular; cada uma traz o proprio NCM e se tem ou nao
// substituicao tributaria. Vira um "pedido" de mentira e segue o caminho normal da
// emissao — um jeito so de montar nota. `id_venda` vem da tela (um por nota) e
// segura o toque duplo: a segunda chamada devolve a nota que ja saiu.
async function emitirAvulsa(sb: any, req: Request, body: any) {
  const jwt = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "")
  const { data: u } = await sb.auth.getUser(jwt)
  if (!u?.user) return { ok: false, error: "Sessão expirada. Entre de novo." }
  const { data: prof } = await sb.from("profiles").select("empresa_id, perfil").eq("id", u.user.id).maybeSingle()
  const empresaId = prof?.perfil === "super_admin" && body?.empresa_id ? body.empresa_id : prof?.empresa_id
  if (!empresaId) return { ok: false, error: "Usuário sem empresa" }

  const { data: emp } = await sb.from("empresas").select("nota_avulsa").eq("id", empresaId).maybeSingle()
  if (!emp?.nota_avulsa) return { ok: false, error: "A emissão de nota avulsa não está ligada nesta empresa" }
  const { data: fis } = await sb.from("empresa_fiscal").select("regime_tributario, icms_aliquota, pis_aliquota, cofins_aliquota").eq("empresa_id", empresaId).maybeSingle()
  if (fis?.regime_tributario === "normal" && !(Number(fis.icms_aliquota) > 0 && Number(fis.pis_aliquota) > 0 && Number(fis.cofins_aliquota) > 0)) {
    return { ok: false, error: "Faltam as alíquotas de ICMS, PIS e COFINS na configuração fiscal desta empresa" }
  }

  const idVenda = String(body?.id_venda ?? "")
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(idVenda)) return { ok: false, error: "id_venda inválido" }
  const { data: anteriores } = await sb.from("nfce_notas").select("*").eq("empresa_id", empresaId)
    .like("ref", `nfce-avulsa-${idVenda}%`).in("status", ["autorizada", "processando"]).limit(1)
  if (anteriores?.length) return { ok: anteriores[0].status === "autorizada", ja_emitida: true, status: anteriores[0].status, nota: anteriores[0] }

  const forma = String(body?.forma_pagamento ?? "").toLowerCase()
  if (!PAGAMENTO_FOCUS[forma] || forma === "outro") return { ok: false, error: "Escolha a forma de pagamento" }

  const brutos: any[] = Array.isArray(body?.itens) ? body.itens : []
  if (!brutos.length) return { ok: false, error: "Coloque pelo menos uma peça" }
  if (brutos.length > 60) return { ok: false, error: "Máximo de 60 peças por nota" }
  const r2 = (v: number) => Math.round(v * 100) / 100
  const itens: { descricao: string; ncm: string; quantidade: number; valor_unitario: number; st: boolean }[] = []
  for (const [i, x] of brutos.entries()) {
    const descricao = String(x?.descricao ?? "").replace(/\s+/g, " ").trim()
    const ncm = soDigitos(x?.ncm)
    const quantidade = Number(x?.quantidade)
    const valor = Number(x?.valor_unitario)
    const n = `Peça ${i + 1}`
    if (descricao.length < 2) return { ok: false, error: `${n}: escreva a descrição` }
    if (ncm.length !== 8) return { ok: false, error: `${n} (${descricao}): o NCM tem que ter 8 números` }
    if (!(quantidade > 0) || quantidade > 99999) return { ok: false, error: `${n} (${descricao}): quantidade inválida` }
    if (!(valor > 0) || valor > 999999) return { ok: false, error: `${n} (${descricao}): valor inválido` }
    itens.push({ descricao: descricao.slice(0, 120), ncm, quantidade, valor_unitario: r2(valor), st: x?.st === true })
  }
  const total = r2(itens.reduce((s, x) => s + r2(x.quantidade * x.valor_unitario), 0))

  const ped = {
    id: idVenda, empresa_id: empresaId, total, subtotal: total,
    forma_pagamento: forma, pagamentos: null, cliente_nome: null,
    itens: itens.map((x) => ({
      nome: x.descricao, quantidade: x.quantidade, preco_unitario: x.valor_unitario,
      subtotal: r2(x.quantidade * x.valor_unitario),
      _fiscal: { ncm: x.ncm, st: x.st, ...(x.st ? { cfop: "5405" } : {}) },
    })),
  }
  return emitir(sb, "", body?.cpf, undefined, { ped, userId: u.user.id, itens })
}

// Só aceita número que vem logo depois de "CNPJ" ou "CPF" e com dígito
// verificador certo — telefone ou chave Pix solta no texto não vira documento.
function documentoNaObservacao(obs: unknown): string | null {
  const texto = String(obs ?? "")
  const achados = [
    ...texto.matchAll(/cnpj\D{0,12}?(\d{2}\.?\d{3}\.?\d{3}\s?\/?\s?\d{4}\s?-?\s?\d{2})(?!\d)/gi),
    ...texto.matchAll(/cpf\D{0,12}?(\d{3}\.?\d{3}\.?\d{3}\s?-?\s?\d{2})(?!\d)/gi),
  ]
  for (const m of achados) {
    const d = m[1].replace(/\D/g, "")
    if (digitosConferem(d)) return d
  }
  return null
}

function digitosConferem(d: string): boolean {
  if (/^(\d)\1+$/.test(d)) return false
  const dv = (base: string, maiorPeso: number) => {
    let soma = 0, peso = 2
    for (let i = base.length - 1; i >= 0; i--) {
      soma += Number(base[i]) * peso
      peso = peso === maiorPeso ? 2 : peso + 1
    }
    const r = soma % 11
    return r < 2 ? 0 : 11 - r
  }
  const maior = d.length === 14 ? 9 : 11
  const n = d.length - 2
  return dv(d.slice(0, n), maior) === Number(d[n]) && dv(d.slice(0, n + 1), maior) === Number(d[n + 1])
}

async function emitir(sb: any, pedidoId: string, cpf?: string, comandaId?: string,
                      avulsa?: { ped: any; userId: string; itens: unknown[] }) {
  if (!pedidoId && !comandaId && !avulsa) return { ok: false, error: "pedido_id ou comanda_id obrigatório" }

  const ped = avulsa ? avulsa.ped : comandaId
    ? await pedidoDaComanda(sb, comandaId)
    : (await sb.from("pedidos_delivery").select("*").eq("id", pedidoId).maybeSingle()).data
  if (!ped) return { ok: false, error: comandaId ? "comanda não encontrada" : "pedido não encontrado" }

  // Já emitida e autorizada? devolve a existente (idempotência). A comanda usa
  // a mesma coluna: uma venda, uma nota, venha de onde vier. (A avulsa ja
  // conferiu pelo id_venda.)
  if (!avulsa) {
    const chave = comandaId ? "comanda_id" : "pedido_id"
    const { data: jaTem } = await sb.from("nfce_notas")
      .select("*").eq(chave, comandaId ?? pedidoId).eq("status", "autorizada").maybeSingle()
    if (jaTem) return { ok: true, ja_emitida: true, nota: jaTem }
  }

  const { data: emp } = await sb.from("empresas").select("cnpj, estado").eq("id", ped.empresa_id).maybeSingle()
  const { data: fis } = await sb.from("empresa_fiscal").select("*").eq("empresa_id", ped.empresa_id).maybeSingle()
  if (!fis || !fis.ativo) return { ok: false, error: "Emissão de NFC-e não está habilitada nesta loja" }
  if (!fis.focus_registrada) return { ok: false, error: "Loja ainda não registrada no emissor (suba o A1 em Minha Loja → Nota Fiscal)" }

  const cnpj = soDigitos(emp?.cnpj)
  const ambiente = fis.ambiente === "producao" ? "producao" : "homologacao"
  const token = await tokenDaLoja(sb, ped.empresa_id, cnpj, ambiente)
  if (!token) return { ok: false, error: `Não consegui o token do Focus desta loja (${ambiente}). Registre a loja de novo em Minha Loja → Nota Fiscal` }

  const ncm = fis.ncm_padrao || "21069090"
  const cfop = fis.cfop_padrao || "5102"
  const csosn = fis.csosn_padrao || "102"
  const origem = fis.origem_padrao || "0"

  // TRIBUTOS APROXIMADOS (Lei 12.741/2012, 26/10/2026)
  // Toda nota ao consumidor tem que dizer quanto de imposto vai no preço. O
  // percentual é o aproximado do IBPT pro NCM padrão da loja (alimentos prontos
  // ficam perto de 31,5% somando federal + estadual); a loja pode ajustar em
  // `aliquota_tributos_aprox` na empresa_fiscal quando houver a coluna.
  // Reserva (sem token ou com o IBPT fora do ar): 31,5%. O normal é a alíquota
  // do IBPT por NCM — ver aliquotaIbpt().
  const aliqTrib = Number(fis.aliquota_tributos_aprox) || 31.5

  const itensPed: any[] = Array.isArray(ped.itens) ? ped.itens : []
  if (!itensPed.length) return { ok: false, error: "pedido sem itens" }

  // NCM DE CADA PRODUTO (26/10/2026)
  // A Agv vende bebida, picolé, bala e comida pronta: mandar o NCM de comida
  // pronta em tudo é classificar errado. Vale o NCM do cadastro do produto; o
  // padrão da loja fica só pra quem não tem (ex.: quentinha, self-service).
  const ehUuid = (s: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s)
  const idsProd = [...new Set(itensPed.map(it => String(it.produto_id ?? it.id ?? "")).filter(ehUuid))]
  const ncmPorProduto: Record<string, string> = {}
  // TRIBUTAÇÃO POR PRODUTO (27/10/2026, contador da Agv): bebida e picolé vêm com
  // ICMS-ST pago na compra, e saem com CSOSN 500, CFOP 5405 e CEST. Cada produto
  // pode ter cfop/csosn/origem/cest próprios; o que ficar vazio usa o padrão da loja.
  const fiscalPorProduto: Record<string, { cfop?: string; csosn?: string; origem?: string; cest?: string }> = {}
  if (idsProd.length) {
    const { data: prods } = await sb.from("produtos").select("id, ncm, cfop, csosn, origem, cest").in("id", idsProd).eq("empresa_id", ped.empresa_id)
    for (const p of prods ?? []) {
      const n = soDigitos(p.ncm); if (n.length === 8) ncmPorProduto[p.id] = n
      const f: { cfop?: string; csosn?: string; origem?: string; cest?: string } = {}
      if (soDigitos(p.cfop).length === 4) f.cfop = soDigitos(p.cfop)
      if (soDigitos(p.csosn).length === 3) f.csosn = soDigitos(p.csosn)
      if (/^[0-2]$/.test(String(p.origem ?? ""))) f.origem = String(p.origem)
      if (soDigitos(p.cest).length === 7) f.cest = soDigitos(p.cest)
      fiscalPorProduto[p.id] = f
    }
  }
  // TRAVA (18/11/2026, CDBom): com `exigir_ncm_produto` ligado, item sem NCM no cadastro não
  // cai no NCM padrão da loja (que seria de produto fabricado): a nota não sai e o pedido
  // fica pendente de classificação. `pendente_classificacao` é lido pelo robô (nfce-auto)
  // pra não tentar de novo nem avisar o dono a cada pedido.
  if (fis.exigir_ncm_produto && !avulsa) {
    const semNcm = itensPed.filter((it) => !ncmPorProduto[String(it.produto_id ?? it.id ?? "")])
    if (semNcm.length) {
      const nomes = [...new Set(semNcm.map((it) => String(it.nome ?? it.descricao ?? "item")))].slice(0, 5).join(", ")
      return { ok: false, pendente_classificacao: true, error: `Sem classificação fiscal (NCM) no cadastro: ${nomes}. A nota fica pendente até o contador classificar esses produtos.` }
    }
  }
  // Item de nota avulsa traz a classificacao junto (`_fiscal`); o resto vem do cadastro.
  const fiscalDoItem = (it: any) => it._fiscal ?? fiscalPorProduto[String(it.produto_id ?? it.id ?? "")] ?? {}

  const uf = String(emp?.estado ?? "RN").toUpperCase()
  const ncmDoItem = (it: any) => it._fiscal?.ncm ?? ncmPorProduto[String(it.produto_id ?? it.id ?? "")] ?? ncm
  const ibpt: Record<string, Awaited<ReturnType<typeof aliquotaIbpt>>> = {}
  for (const n of new Set(itensPed.map(ncmDoItem))) ibpt[n] = await aliquotaIbpt(sb, n, uf)
  const fontesIbpt = new Set<string>()
  const pctDoItem = (it: any): number => {
    const r = ibpt[ncmDoItem(it)]
    if (!r) return aliqTrib
    fontesIbpt.add(`${r.versao} ${r.chave}`.trim())
    // origem 1 e 2 = mercadoria estrangeira: vale a coluna "importado"
    const federal = origem === "1" || origem === "2" ? r.importado : r.nacional
    return federal + r.estadual + r.municipal
  }

  const items = itensPed.map((it, idx) => {
    const qtd = Number(it.quantidade ?? it.qtd ?? 1) || 1
    const unit = Number(it.preco_unitario ?? it.preco ?? 0) || 0
    const bruto = Number(it.subtotal ?? (unit * qtd)) || unit * qtd
    const fi = fiscalDoItem(it)
    return {
      numero_item: String(idx + 1),
      codigo_produto: String(it.codigo ?? it.id ?? idx + 1),
      descricao: descricaoDoItem(String(it.nome ?? it.descricao ?? "Item")),
      codigo_ncm: ncmDoItem(it),
      ...(fi.cest ? { cest: fi.cest } : {}),
      cfop: fi.cfop ?? cfop,
      unidade_comercial: "UN",
      unidade_tributavel: "UN",
      quantidade_comercial: qtd,
      quantidade_tributavel: qtd,
      valor_unitario_comercial: unit,
      valor_unitario_tributavel: unit,
      valor_bruto: Number(bruto.toFixed(2)),
      icms_origem: fi.origem ?? origem,
      icms_situacao_tributaria: fi.csosn ?? csosn,
      valor_total_tributos: Number((bruto * pctDoItem(it) / 100).toFixed(2)),
    }
  })
  const tribTotal = Number(items.reduce((s, i) => s + (i.valor_total_tributos as number), 0).toFixed(2))
  // Divisão por esfera pro cupom: federal por item (arredondado como o total) e o
  // estadual é o que sobra, então federal + estadual SEMPRE fecha com o total.
  // Sem alíquota do IBPT (reserva de 31,5%) não há como dividir: fica só o total.
  const todosComIbpt = itensPed.every((it) => !!ibpt[ncmDoItem(it)])
  const tribFederal = todosComIbpt
    ? Number(itensPed.reduce((s, it, i) => {
        const r = ibpt[ncmDoItem(it)]!
        const fed = origem === "1" || origem === "2" ? r.importado : r.nacional
        return s + Number(((items[i].valor_bruto as number) * fed / 100).toFixed(2))
      }, 0).toFixed(2))
    : null
  const tribEstadual = tribFederal === null ? null : Number(Math.max(0, tribTotal - tribFederal).toFixed(2))

  const total = Number(ped.total ?? ped.subtotal ?? 0) || items.reduce((s, i) => s + i.valor_bruto, 0)
  // Taxa de entrega / acrescimo / desconto: o que o cliente pagou (total) difere da soma dos
  // itens. Sem ajustar, a nota sai com pagamento maior (ou menor) que o total e a SEFAZ
  // rejeita ("Ausencia de troco..."). Diferenca positiva vai em outras despesas (vOutro),
  // negativa em desconto, ambos no primeiro item.
  const somaItens = Number(items.reduce((s, i) => s + (i.valor_bruto as number), 0).toFixed(2))
  const difTotal = Number((total - somaItens).toFixed(2))
  let totalNota = somaItens
  if (items.length > 0 && Math.abs(difTotal) >= 0.01) {
    const aplicado = difTotal > 0 ? difTotal : -Math.min(-difTotal, items[0].valor_bruto as number)
    Object.assign(items[0], aplicado > 0
      ? { valor_outras_despesas: aplicado }
      : { valor_desconto: -aplicado })
    totalNota = Number((somaItens + aplicado).toFixed(2))
  }
  // Pagamento em duas formas (mig 0274): cada parte sai como uma forma na nota.
  const partesPag: { forma: string; valor: number }[] =
    Array.isArray(ped.pagamentos) && ped.pagamentos.length > 1
      ? ped.pagamentos.map((x: { forma: string; valor: number }) => ({ forma: String(x.forma ?? "outro").toLowerCase(), valor: Number(x.valor) || 0 }))
      : [{ forma: String(ped.forma_pagamento ?? "outro").toLowerCase(), valor: totalNota }]
  const formasNota = partesPag.map(x => ({
    forma_pagamento: PAGAMENTO_FOCUS[x.forma] ?? "99",
    valor_pagamento: Number(x.valor.toFixed(2)),
  }))
  // Pagamento tem que fechar com o total da nota ao centavo: sobra de arredondamento
  // (total quebrado tipo 110,70308) vai na ultima parte.
  if (formasNota.length > 0) {
    const somaPag = Number(formasNota.reduce((s, f) => s + f.valor_pagamento, 0).toFixed(2))
    const resto = Number((totalNota - somaPag).toFixed(2))
    if (Math.abs(resto) > 0 && Math.abs(resto) <= 0.05) {
      const ult = formasNota[formasNota.length - 1]
      ult.valor_pagamento = Number((ult.valor_pagamento + resto).toFixed(2))
    }
  }

  // REGIME NORMAL (Lucro Presumido, 03/12/2026, Auto Mec): o ICMS e destacado na nota
  // (CST 00, base = valor do item, aliquota da empresa) e o PIS/COFINS vai item a item.
  // Peca com substituicao tributaria (o ICMS ja foi pago antes) sai CST 60, sem destaque,
  // e CFOP 5405. As lojas do Simples nao passam por aqui (seguem com o CSOSN).
  if (fis.regime_tributario === "normal") {
    const r2 = (v: number) => Math.round(v * 100) / 100
    const aIcms = Number(fis.icms_aliquota) || 0
    const aPis = Number(fis.pis_aliquota) || 0
    const aCof = Number(fis.cofins_aliquota) || 0
    itensPed.forEach((it, i) => {
      const item = items[i] as Record<string, unknown>
      const base = r2((item.valor_bruto as number) + Number(item.valor_outras_despesas ?? 0) - Number(item.valor_desconto ?? 0))
      const st = it._fiscal ? it._fiscal.st === true : item.cfop === "5405"
      if (st) {
        item.icms_situacao_tributaria = "60"
      } else {
        Object.assign(item, {
          icms_situacao_tributaria: "00", icms_modalidade_base_calculo: "3",
          icms_base_calculo: base, icms_aliquota: aIcms, icms_valor: r2(base * aIcms / 100),
        })
      }
      Object.assign(item, {
        pis_situacao_tributaria: "01", pis_base_calculo: base, pis_aliquota_porcentual: aPis, pis_valor: r2(base * aPis / 100),
        cofins_situacao_tributaria: "01", cofins_base_calculo: base, cofins_aliquota_porcentual: aCof, cofins_valor: r2(base * aCof / 100),
        // Reforma Tributária: regime normal já destaca IBS/CBS (2026 = alíquotas
        // de teste, CBS 0,9% e IBS estadual 0,1%; tributação integral 000/000001).
        ibs_cbs_situacao_tributaria: "000", ibs_cbs_classificacao_tributaria: "000001",
        ibs_cbs_base_calculo: base,
        ibs_uf_aliquota: 0.1, ibs_uf_valor: r2(base * 0.1 / 100),
        ibs_mun_aliquota: 0, ibs_mun_valor: 0,
        cbs_aliquota: 0.9, cbs_valor: r2(base * 0.9 / 100),
      })
    })
  }

  let ref = avulsa ? `nfce-avulsa-${ped.id}` : `nfce-${comandaId ?? pedidoId}`
  // Venda cuja nota foi cancelada (saiu sem o CNPJ, por exemplo): a referência
  // antiga fica presa à cancelada no emissor, então a nova ganha sufixo.
  if (!avulsa) {
    const { count } = await sb.from("nfce_notas").select("id", { count: "exact", head: true })
      .eq(comandaId ? "comanda_id" : "pedido_id", comandaId ?? pedidoId).eq("status", "cancelada")
    if (count) ref = `${ref}-r${count}`
  }
  const nfce: Record<string, unknown> = {
    cnpj_emitente: cnpj,
    data_emissao: agoraBrasil(),
    natureza_operacao: "VENDA AO CONSUMIDOR",
    presenca_comprador: "1",
    modalidade_frete: "9",
    local_destino: "1",
    items,
    formas_pagamento: formasNota,
    informacoes_adicionais_contribuinte:
      `Valor aproximado dos tributos: R$ ${tribTotal.toFixed(2).replace(".", ",")} (${(total > 0 ? tribTotal / total * 100 : aliqTrib).toFixed(2).replace(".", ",")}%). Fonte: IBPT${[...fontesIbpt].length ? " " + [...fontesIbpt].join(" ") : ""}`,
  }
  // NOME DE CLIENTE SO EXISTE SE TIVER CPF (24/10/2026)
  //
  // Na NFC-e o bloco do destinatario comeca obrigatoriamente por CNPJ, CPF ou
  // idEstrangeiro; o nome vem DEPOIS. Mandando so o nome, a SEFAZ rejeita no
  // proprio leiaute: "Element 'xNome': This element is not expected".
  //
  // E o nosso caso comum: quase todo pedido tem nome do cliente e NENHUM CPF,
  // porque ninguem pede CPF na nota pra comprar quentinha. Entao, sem CPF, o
  // pedido sai como consumidor nao identificado — que e o certo pra NFC-e.
  // CPF/CNPJ DO CADASTRO (03/12/2026, CDBom — igreja que compra no CNPJ): sem documento
  // digitado na hora, vale o do cliente ligado à venda. Assim a nota automática também
  // sai no CNPJ de quem tem cadastro, sem ninguém correr pra digitar.
  // Primeiro o que foi digitado na hora; depois o que o cliente pediu ao fechar
  // ESTE pedido (mig 0480); só então o cadastro.
  let docVenda = cpf
  if (!soDigitos(docVenda) && ped.documento_nota) docVenda = ped.documento_nota
  if (!soDigitos(docVenda) && ped.cliente_id) {
    const { data: cli } = await sb.from("clientes").select("cnpj_cpf").eq("id", ped.cliente_id).eq("empresa_id", ped.empresa_id).maybeSingle()
    const d = soDigitos(cli?.cnpj_cpf)
    if (d.length === 11 || d.length === 14) docVenda = d
  }
  // Cliente do site escreve o CNPJ na OBSERVAÇÃO (CDBom #2179, 10/12/2026: a
  // nota automática saiu sem). Sem documento digitado nem no cadastro, vale esse.
  let docDaObs = false
  if (!soDigitos(docVenda)) {
    const d = documentoNaObservacao(ped.observacoes)
    if (d) { docVenda = d; docDaObs = true }
  }
  const cpfLimpo = soDigitos(docVenda)
  // 11 digitos = CPF, 14 = CNPJ (empresa que pede a nota no CNPJ dela).
  if (cpfLimpo.length === 11 || cpfLimpo.length === 14) {
    if (cpfLimpo.length === 11) nfce.cpf_destinatario = cpfLimpo
    else nfce.cnpj_destinatario = cpfLimpo
    if (ped.cliente_nome && ped.cliente_nome !== "Cliente iFood"
        && !((docDaObs || ped.documento_nota) && cpfLimpo.length === 14)) {
      nfce.nome_destinatario = ped.cliente_nome
    }
  }

  // grava rascunho antes de enviar (rastro mesmo se cair)
  // Nota avulsa não tem pedido: pedido_id "" quebrava o uuid e o registro
  // sumia calado (a nota saía na SEFAZ sem rastro aqui). Agora vai nulo e,
  // se a gravação falhar, o motivo aparece no log.
  const { data: rascunho, error: errRascunho } = await sb.from("nfce_notas").insert({
    empresa_id: ped.empresa_id, pedido_id: (comandaId || avulsa) ? null : pedidoId,
    comanda_id: comandaId ?? null, status: "processando",
    ambiente, ref, valor_total: Number(total.toFixed(2)),
    destinatario_doc: (cpfLimpo.length === 11 || cpfLimpo.length === 14) ? cpfLimpo : null,
    ...(avulsa ? { itens_avulsos: avulsa.itens, forma_pagamento: ped.forma_pagamento, emitida_por: avulsa.userId } : {}),
  }).select("id").maybeSingle()
  if (errRascunho) console.error("nfce_notas insert falhou:", errRascunho.message)
  const notaId = rascunho?.id

  const enviar = async (refUsada: string) => {
    const res = await fetch(`${FOCUS_HOST[ambiente]}/v2/nfce?ref=${encodeURIComponent(refUsada)}`, {
      method: "POST",
      headers: { "Authorization": authHeader(token), "Content-Type": "application/json" },
      body: JSON.stringify(nfce),
    })
    const data = await res.json().catch(() => ({}))
    return mapearRetornoFocus(data, ambiente)
  }
  let refUsada = ref
  let patch = await enviar(refUsada)

  // NUMERO REPETIDO (rejeicao 539, "Duplicidade de NF-e, com diferenca na Chave
  // de Acesso") (Agv, 26/10/2026): a venda de mesa foi recusada porque o numero
  // que o emissor escolheu ja existia na SEFAZ — era o da nota no 1 da serie 10,
  // que o delivery tinha emitido dois dias antes. Reenviar com uma referencia
  // NOVA faz o emissor pegar o proximo numero livre. So repete nesse erro: se a
  // resposta se perdesse (queda de rede), repetir poderia emitir a nota em dobro.
  for (let tentativa = 2; tentativa <= 3 && patch.status === "rejeitada"
       && /duplicidade|539/i.test(String(patch.motivo_rejeicao ?? "")); tentativa++) {
    refUsada = `${ref}-${tentativa}`
    patch = await enviar(refUsada)
  }
  // Se a SEFAZ/emissor recusar por causa do valor de tributos (ex.: 685, total
  // diferente da soma dos itens), reenvia sem o campo item a item: a frase em
  // informacoes_adicionais continua cobrindo a exigência e a venda não trava.
  if (patch.status === "rejeitada" && /tribut|685|vTotTrib/i.test(String(patch.motivo_rejeicao ?? ""))) {
    for (const it of items) delete (it as Record<string, unknown>).valor_total_tributos
    refUsada = `${refUsada}-t`
    patch = await enviar(refUsada)
  }
  // NCM do produto que a SEFAZ não reconhece (778): volta pro padrão da loja pra
  // venda não travar na frente do cliente. O motivo fica no log da nota anterior.
  if (patch.status === "rejeitada" && /ncm|778/i.test(String(patch.motivo_rejeicao ?? ""))) {
    for (const it of items) (it as Record<string, unknown>).codigo_ncm = ncm
    refUsada = `${refUsada}-n`
    patch = await enviar(refUsada)
  }
  // A consulta e o cancelamento acham a nota pela referencia: tem que ser a que valeu.
  patch.ref = refUsada

  // O cupom impresso pelo app da impressora lê daqui (Lei 12.741).
  patch.tributos_valor = tribTotal
  patch.tributos_federal = tribFederal
  patch.tributos_estadual = tribEstadual
  patch.tributos_fonte = ["IBPT", ...fontesIbpt].join(" ")
  if (notaId) await sb.from("nfce_notas").update(patch).eq("id", notaId)
  const { data: nota } = await sb.from("nfce_notas").select("*").eq("id", notaId).maybeSingle()

  const okStatus = patch.status === "autorizada"
  return { ok: okStatus, status: patch.status, nota, mensagem: patch.motivo_rejeicao ?? undefined }
}

// ─────────────────────────────────────────────────────────────────────
// SIMULAR — manda uma nota de TESTE pro ambiente de HOMOLOGAÇÃO da SEFAZ
// ─────────────────────────────────────────────────────────────────────
// Pra provar uma regra fiscal nova (ex.: ICMS-ST com CSOSN 500 e CEST) sem emitir
// documento de verdade numa loja em produção. Só aceita a chave de serviço (quem
// roda isto é o desenvolvedor, não a loja); não grava nada em nfce_notas. A nota
// de homologação não tem valor fiscal.
// itens: [{ nome, preco, quantidade, ncm, cfop, csosn, cest, origem }]
async function simular(sb: any, req: Request, empresaId: string, itensIn: any[]) {
  const jwt = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "")
  // O gateway já conferiu a assinatura do JWT (verify_jwt); aqui só olho o papel.
  // Cobre as duas chaves de serviço do projeto (a antiga em JWT e a que o servidor injeta).
  let papel = ""
  try { papel = JSON.parse(atob(jwt.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")))?.role ?? "" } catch { papel = "" }
  if (papel !== "service_role") return { ok: false, error: "só com a chave de serviço" }
  if (!empresaId || !Array.isArray(itensIn) || !itensIn.length) return { ok: false, error: "empresa_id e itens obrigatórios" }

  const { data: emp } = await sb.from("empresas").select("cnpj").eq("id", empresaId).maybeSingle()
  const { data: fis } = await sb.from("empresa_fiscal").select("*").eq("empresa_id", empresaId).maybeSingle()
  const cnpj = soDigitos(emp?.cnpj)
  const token = await tokenDaLoja(sb, empresaId, cnpj, "homologacao")
  if (!token) return { ok: false, error: "sem token de homologação desta loja" }

  let total = 0
  const items = itensIn.map((it: any, idx: number) => {
    const qtd = Number(it.quantidade ?? 1) || 1
    const unit = Number(it.preco ?? 0) || 0
    const bruto = Number((qtd * unit).toFixed(2))
    total += bruto
    return {
      numero_item: String(idx + 1),
      codigo_produto: String(idx + 1),
      descricao: descricaoDoItem(String(it.nome ?? "Item")),
      codigo_ncm: soDigitos(it.ncm) || (fis?.ncm_padrao ?? "21069090"),
      ...(soDigitos(it.cest).length === 7 ? { cest: soDigitos(it.cest) } : {}),
      cfop: soDigitos(it.cfop) || (fis?.cfop_padrao ?? "5102"),
      unidade_comercial: "UN", unidade_tributavel: "UN",
      quantidade_comercial: qtd, quantidade_tributavel: qtd,
      valor_unitario_comercial: unit, valor_unitario_tributavel: unit,
      valor_bruto: bruto,
      icms_origem: String(it.origem ?? fis?.origem_padrao ?? "0"),
      icms_situacao_tributaria: soDigitos(it.csosn) || (fis?.csosn_padrao ?? "102"),
      valor_total_tributos: Number((bruto * 0.35).toFixed(2)),
    }
  })

  const ref = `teste-${Date.now()}`
  const res = await fetch(`${FOCUS_HOST.homologacao}/v2/nfce?ref=${ref}`, {
    method: "POST",
    headers: { "Authorization": authHeader(token), "Content-Type": "application/json" },
    body: JSON.stringify({
      cnpj_emitente: cnpj, data_emissao: agoraBrasil(),
      natureza_operacao: "VENDA AO CONSUMIDOR", presenca_comprador: "1", modalidade_frete: "9", local_destino: "1",
      items, formas_pagamento: [{ forma_pagamento: "01", valor_pagamento: Number(total.toFixed(2)) }],
    }),
  })
  const data = await res.json().catch(() => ({}))
  const patch = mapearRetornoFocus(data, "homologacao")
  return { ok: patch.status === "autorizada", status: patch.status, motivo: patch.motivo_rejeicao ?? null, ref, resposta: data }
}

// ─────────────────────────────────────────────────────────────────────
// CONSULTAR — reconsulta status no Focus (nota que ficou processando)
// ─────────────────────────────────────────────────────────────────────
async function consultar(sb: any, notaId?: string, refIn?: string) {
  let ref = refIn
  let nota: any = null
  if (notaId) {
    const r = await sb.from("nfce_notas").select("*").eq("id", notaId).maybeSingle()
    nota = r.data
    ref = nota?.ref
  }
  if (!ref) return { ok: false, error: "informe nota_id ou ref" }
  const ambiente = nota?.ambiente === "producao" ? "producao" : "homologacao"
  const { data: empNota } = await sb.from("empresas").select("cnpj").eq("id", nota?.empresa_id).maybeSingle()
  const token = await tokenDaLoja(sb, nota?.empresa_id, soDigitos(empNota?.cnpj), ambiente)
  if (!token) return { ok: false, error: `Não consegui o token do Focus desta loja (${ambiente})` }

  const res = await fetch(`${FOCUS_HOST[ambiente]}/v2/nfce/${encodeURIComponent(ref)}`, {
    headers: { "Authorization": authHeader(token) },
  })
  const data = await res.json().catch(() => ({}))
  const patch = mapearRetornoFocus(data, ambiente)
  if (nota?.id) await sb.from("nfce_notas").update(patch).eq("id", nota.id)
  return { ok: patch.status === "autorizada", status: patch.status, retorno: data }
}

// ─────────────────────────────────────────────────────────────────────
// CANCELAR — a SEFAZ aceita por um prazo curto (em geral 30 min na NFC-e;
// depois disso o cancelamento é por evento e pode ser recusado).
// A nota só cancela se for da loja de quem está logado.
// ─────────────────────────────────────────────────────────────────────
async function cancelar(sb: any, req: Request, notaId?: string, justificativa?: string) {
  if (!notaId) return { ok: false, error: "nota_id obrigatório" }
  const just = String(justificativa ?? "").trim()
  if (just.length < 15) return { ok: false, error: "Escreva o motivo do cancelamento (mínimo 15 letras)" }

  const jwt = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "")
  // O robo nfce-auto cancela em nome do sistema, com a chave de servico (so quem
  // tem o segredo passa; igual a chave, nao parecida).
  const chaveServico = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? ""
  const ehServico = !!chaveServico && jwt === chaveServico

  const { data: nota } = await sb.from("nfce_notas").select("*").eq("id", notaId).maybeSingle()
  if (!nota) return { ok: false, error: "nota não encontrada" }
  if (!ehServico) {
    const { data: u } = await sb.auth.getUser(jwt)
    if (!u?.user) return { ok: false, error: "sessão inválida" }
    const { data: prof } = await sb.from("profiles").select("empresa_id, perfil").eq("id", u.user.id).maybeSingle()
    if (prof?.perfil !== "super_admin" && prof?.empresa_id !== nota.empresa_id) return { ok: false, error: "sem permissão" }
  }
  if (nota.status !== "autorizada") return { ok: false, error: "só dá pra cancelar nota autorizada" }

  const { data: emp } = await sb.from("empresas").select("cnpj").eq("id", nota.empresa_id).maybeSingle()
  const ambiente = nota.ambiente === "producao" ? "producao" : "homologacao"
  const token = await tokenDaLoja(sb, nota.empresa_id, soDigitos(emp?.cnpj), ambiente)
  if (!token) return { ok: false, error: "Não consegui o token do Focus desta loja" }

  const res = await fetch(`${FOCUS_HOST[ambiente]}/v2/nfce/${encodeURIComponent(nota.ref)}`, {
    method: "DELETE",
    headers: { "Authorization": authHeader(token), "Content-Type": "application/json" },
    body: JSON.stringify({ justificativa: just }),
  })
  const data = await res.json().catch(() => ({}))
  const okFocus = res.ok && /cancel/i.test(String(data?.status ?? ""))
  if (!okFocus) {
    return { ok: false, error: data?.mensagem_sefaz ?? data?.mensagem ?? `Focus ${res.status}` }
  }
  await sb.from("nfce_notas").update({ status: "cancelada", motivo_rejeicao: `Cancelada: ${just}` }).eq("id", notaId)
  return { ok: true, mensagem: "Nota cancelada na SEFAZ." }
}

// Data de emissao no horario de Brasilia, com o fuso escrito (30/11/2026, Agv).
// Em UTC, das 21h a meia-noite ja e "amanha": no ultimo dia do mes a chave da
// nota saia com o mes seguinte e a SEFAZ rejeitava ("Digito Verificador da chave
// de acesso composta invalida").
function agoraBrasil(): string {
  return new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString().slice(0, 19) + "-03:00"
}

// Traduz o retorno do Focus pro nosso registro nfce_notas
function mapearRetornoFocus(data: any, ambiente: string): Record<string, unknown> {
  const host = FOCUS_HOST[ambiente as "homologacao" | "producao"]
  const st = String(data?.status ?? "").toLowerCase()
  let status = "processando"
  if (st === "autorizado") status = "autorizada"
  else if (st.includes("erro") || st === "rejeitado" || st === "denegado") status = "rejeitada"
  else if (st === "cancelado") status = "cancelada"
  // RESPOSTA SEM STATUS E ERRO, NAO ESPERA (24/10/2026)
  // Quando o emissor recusa a nota ele devolve {codigo, mensagem} e NENHUM
  // status. Caindo no padrao, a nota ficava "processando" pra sempre e a
  // consulta seguinte dizia "nota nao encontrada" — ninguem descobria o motivo
  // real, que estava escrito ali na primeira resposta.
  else if (!st && (data?.codigo || data?.mensagem || data?.erros)) status = "rejeitada"

  const patch: Record<string, unknown> = { status }
  if (data?.chave_nfe) patch.chave_acesso = data.chave_nfe
  if (data?.numero) patch.numero = Number(soDigitos(data.numero)) || null
  if (data?.serie) patch.serie = Number(soDigitos(data.serie)) || null
  if (data?.qrcode_url) patch.qrcode_url = data.qrcode_url
  if (data?.caminho_danfe) patch.danfe_url = data.caminho_danfe.startsWith("http") ? data.caminho_danfe : host + data.caminho_danfe
  if (data?.caminho_xml_nota_fiscal) patch.xml_url = data.caminho_xml_nota_fiscal.startsWith("http") ? data.caminho_xml_nota_fiscal : host + data.caminho_xml_nota_fiscal
  if (status === "rejeitada") {
    // Com o detalhe dos erros junto: "Erro na validação do Schema XML" sozinho não
    // diz o que consertar (era uma descrição com mais de 120 letras).
    const detalhes = Array.isArray(data?.erros) ? data.erros.map((e: any) => e?.mensagem).filter(Boolean).join("; ") : ""
    const base = data?.mensagem_sefaz ?? data?.mensagem ?? data?.erros?.[0]?.mensagem
    patch.motivo_rejeicao = (base && detalhes && !String(base).includes(detalhes) ? `${base}: ${detalhes}`.slice(0, 500) : base)
      ?? (data?.codigo ? String(data.codigo) : null)
      ?? JSON.stringify(data ?? {}).slice(0, 300)
  }
  return patch
}
