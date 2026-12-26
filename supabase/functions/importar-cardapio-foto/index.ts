// Lê a FOTO (ou PDF) de um cardápio e devolve categorias + produtos + preços em JSON,
// pra quem está abrindo a loja conferir e importar com um toque (tela Produtos →
// "Importar cardápio por foto"). NÃO grava nada: só lê. Quem grava é o gestor, depois
// que a pessoa confere.
//
// Entrada (POST JSON, com o login do usuário no Authorization):
//   { arquivos: [{ base64: string, mimetype: string }], categorias_existentes?: string[] }
// Saída:
//   { ok, categorias: [{ nome, produtos: [{ nome, preco, descricao }] }], avisos: string[] }

import { serve } from "https://deno.land/std@0.168.0/http/server.ts"

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
}
const ANTHROPIC_API_KEY = Deno.env.get("ANTHROPIC_API_KEY") ?? ""
const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? ""
const SUPABASE_ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY") ?? ""
const MODELO = Deno.env.get("MODELO_CARDAPIO") ?? "claude-sonnet-5-6"

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors })
  const json = (d: unknown, s = 200) =>
    new Response(JSON.stringify(d), { status: s, headers: { ...cors, "Content-Type": "application/json" } })

  try {
    // Gasta dinheiro de IA: só com login válido (qualquer usuário de loja).
    const auth = req.headers.get("authorization") ?? ""
    const ru = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
      headers: { Authorization: auth, apikey: SUPABASE_ANON_KEY },
    })
    if (!ru.ok) return json({ ok: false, error: "Faça login de novo." }, 401)

    if (!ANTHROPIC_API_KEY) return json({ ok: false, error: "IA não configurada (ANTHROPIC_API_KEY)." }, 503)

    const body = await req.json().catch(() => ({}))
    const arquivos: { base64: string; mimetype: string }[] =
      (Array.isArray(body?.arquivos) ? body.arquivos : []).filter((a: any) => a?.base64).slice(0, 6)
    const existentes: string[] = (Array.isArray(body?.categorias_existentes) ? body.categorias_existentes : [])
      .map((c: unknown) => String(c ?? "").trim()).filter(Boolean).slice(0, 80)
    if (!arquivos.length) return json({ ok: false, error: "Nenhuma foto recebida." }, 400)

    const blocos = arquivos.map((a) => {
      const mt = a.mimetype || "image/jpeg"
      return mt === "application/pdf"
        ? { type: "document", source: { type: "base64", media_type: "application/pdf", data: a.base64 } }
        : { type: "image", source: { type: "base64", media_type: mt, data: a.base64 } }
    })

    const system = [
      "Você lê a FOTO (ou PDF) de um CARDÁPIO de restaurante, lanchonete, açaiteria, pizzaria, bar ou mercado",
      "e devolve as categorias e os produtos com preço, pra cadastrar numa loja de delivery.",
      "",
      "Responda SOMENTE com JSON válido, sem texto antes ou depois, neste formato:",
      "{",
      '  "categorias": [ { "nome": string, "produtos": [ { "nome": string, "preco": number, "descricao": string | null } ] } ],',
      '  "avisos": [ string ]',
      "}",
      "",
      "Regras:",
      "- Mantenha a ORDEM do cardápio (categorias e produtos, de cima pra baixo, da esquerda pra direita).",
      "- 'preco' é número em reais, com ponto decimal (R$ 12,50 vira 12.5). Sem preço legível: use 0 e avise em 'avisos'.",
      "- Nome do produto: como está escrito, sem o preço. Corrija só erro óbvio de digitação.",
      "- 'descricao': ingredientes/explicação do item se aparecerem; senão null. Não invente.",
      "- Produto com TAMANHOS ou VARIAÇÕES de preço (ex.: 'Pizza Calabresa P 30 / M 40 / G 50', 'Suco 300ml 6 / 500ml 9'):",
      "  crie UM produto por variação, com o tamanho no nome (ex.: 'Pizza Calabresa (P)', 'Pizza Calabresa (G)').",
      "- Quando o TÍTULO da categoria define o tipo (ex.: 'Cerveja 600ml', 'Cerveja em lata', 'Cerveja Long Neck'), NÃO ponha o título como prefixo do nome.",
      "  Ponha o tipo no FIM do nome: 'Heineken 600ml', 'Skol (lata)', 'Heineken Long Neck'. Só faça isso quando o tipo não estiver no próprio nome do item.",
      "- Número colado no nome que é só o PREÇO repetido (ex.: linha 'Heineken 10' com preço R$ 10,00) não faz parte do nome: devolva 'Heineken'.",
      "- Item com o NOME riscado à caneta/rasurado foi retirado do cardápio: NÃO inclua.",
      "- PREÇO riscado, coberto à caneta ou ilegível: use preco 0 e avise em 'avisos' qual categoria/itens ficaram sem preço. Não chute o valor.",
      "- Leia com cuidado: foto de celular, letra pequena e nomes de bebida/marca regionais (Caranguejo, Caninha 51, Pitu, Ipioca, Red Label, Natu Nobilis, Domecq, Smirnoff). Não invente palavra que não está escrita.",
      "- Combos e promoções entram como produtos normais, numa categoria 'Combos' ou 'Promoções' se o cardápio tiver.",
      "- Adicionais/extras soltos (ex.: 'Bacon extra +3') viram produtos numa categoria 'Adicionais'.",
      "- Se o cardápio não tem título de categoria, agrupe por bom senso (Lanches, Bebidas, Sobremesas...).",
      "- Várias fotos são partes do MESMO cardápio: junte, sem repetir categoria nem produto.",
      "- Ignore telefone, endereço, redes sociais, horário, taxa de entrega e textos de propaganda.",
      "- Se a foto estiver ilegível, cortada ou não for um cardápio, devolva categorias vazias e explique em 'avisos'.",
      existentes.length
        ? "- A loja JÁ TEM estas categorias: " + existentes.join(" | ") + ". Se uma categoria do cardápio for a mesma, use o NOME EXATO da loja."
        : "",
    ].filter(Boolean).join("\n")

    const claudeRes = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: MODELO,
        max_tokens: 8000,
        system,
        messages: [{
          role: "user",
          content: [...blocos, { type: "text", text: "Extraia o cardápio e responda só com o JSON." }],
        }],
      }),
    })

    if (!claudeRes.ok) {
      const err = await claudeRes.text()
      console.error("Claude error:", err)
      return json({ ok: false, error: "A IA não conseguiu ler agora. Tente de novo.", detalhe: err.slice(0, 300) }, 502)
    }

    const data = await claudeRes.json()
    // Modelos mais novos mandam um bloco "thinking" antes do texto: pega o bloco de texto.
    const texto: string = (Array.isArray(data?.content) ? data.content : [])
      .filter((b: any) => b?.type === "text").map((b: any) => b.text ?? "").join("\n")
    const ini = texto.indexOf("{")
    const fim = texto.lastIndexOf("}")
    if (ini === -1 || fim === -1) {
      console.error("Sem JSON na resposta:", JSON.stringify(data).slice(0, 600))
      return json({ ok: false, error: "Não consegui interpretar o cardápio.", detalhe: JSON.stringify(data).slice(0, 400) }, 422)
    }

    let parsed: any
    try { parsed = JSON.parse(texto.slice(ini, fim + 1)) } catch {
      return json({ ok: false, error: "Não consegui interpretar o cardápio (resposta cortada). Mande menos fotos de uma vez." }, 422)
    }

    // Limpa o que a IA devolveu: nada de nome vazio, preço negativo ou categoria sem produto.
    const categorias = (Array.isArray(parsed.categorias) ? parsed.categorias : [])
      .map((c: any) => ({
        nome: String(c?.nome ?? "").trim().slice(0, 80),
        produtos: (Array.isArray(c?.produtos) ? c.produtos : [])
          .map((p: any) => ({
            nome: String(p?.nome ?? "").trim().slice(0, 120),
            preco: Math.max(0, Math.round((Number(p?.preco) || 0) * 100) / 100),
            descricao: p?.descricao ? String(p.descricao).trim().slice(0, 300) : null,
          }))
          .filter((p: any) => p.nome),
      }))
      .filter((c: any) => c.nome && c.produtos.length)

    const avisos = (Array.isArray(parsed.avisos) ? parsed.avisos : []).map((a: unknown) => String(a)).slice(0, 10)
    return json({ ok: true, categorias, avisos })
  } catch (e) {
    console.error(e)
    return json({ ok: false, error: "Erro inesperado: " + (e instanceof Error ? e.message : String(e)) }, 500)
  }
})
