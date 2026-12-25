import { createClient } from '@supabase/supabase-js'

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL || 'https://placeholder.supabase.co'
const supabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY || 'placeholder-anon-key'

// ALARME DO CORTE DE 1000.
//
// O PostgREST devolve no maximo 1000 linhas por pedido e NAO avisa que cortou:
// a tela recebe 1000 e acha que acabou. Foi assim que a catraca da academia
// passou dias dizendo "nao reconhecido" pra aluno cadastrado (1.016 alunos,
// 30/11/2026) — e o pior e que ninguem tinha como desconfiar, porque nao
// aparece erro nenhum.
//
// Toda resposta de leitura passa por aqui. Quando vem exatamente no tamanho do
// corte, quase sempre tem linha faltando: grita no console e guarda em
// window.__fwcCortes, que e o que eu olho quando uma conta nao fecha. Quem for
// mexer na tela avisada: troque a consulta por fetchAll(() => ...), logo abaixo.
const CORTE = 1000
function cabecalho(opcoes, nome) {
  const h = opcoes?.headers
  if (!h) return null
  if (typeof h.get === 'function') return h.get(nome)
  for (const k of Object.keys(h)) if (k.toLowerCase() === nome) return h[k]
  return null
}

// De graca: le o Content-Range que o PostgREST ja manda ("0-999/*"), sem tocar
// no corpo da resposta. Ler o JSON de novo custaria caro justo no aparelho
// fraco — o PC da academia leva meio segundo em cada leitura de rosto.
function olhoNoCorte(url, opcoes, resposta) {
  try {
    // Quem pediu uma faixa (o fetchAll, o .limit()) sabe o que esta fazendo.
    if (cabecalho(opcoes, 'range')) return
    const u = String(url)
    if (u.includes('limit=') || u.includes('offset=')) return
    const faixa = resposta.headers.get('content-range')   // "0-999/*"
    if (!faixa) return
    const fim = Number(faixa.split('/')[0].split('-')[1])
    if (fim !== CORTE - 1) return
    const limpa = u.split('/rest/v1/')[1] || u
    const lista = (window.__fwcCortes = window.__fwcCortes || [])
    if (!lista.includes(limpa)) lista.push(limpa)
    console.warn('[FWC] Esta consulta voltou com exatamente 1000 linhas — o '
      + 'Supabase corta aí e NÃO avisa. Troque por fetchAll(). →', limpa)
  } catch { /* sem Content-Range: nada a conferir */ }
}

// LOGIN VENCIDO NO MEIO DO DIA.
//
// O gestor fica aberto o dia inteiro no balcao. Quando o token vence e a renovacao
// automatica nao rodou (PC suspenso, aba em segundo plano, rede que caiu), o
// PostgREST responde 401 "JWT expired" — e as telas leem `data ?? []`, entao a
// loja via o Salao VAZIO, sem mesa nenhuma, com a conta aberta la no banco
// (DoChef, 24/12/2026). Aqui o 401 de login vencido vira: renova e repete o
// pedido (a pessoa nem percebe); se nao der pra renovar de jeito nenhum, sai da
// conta e cai na tela de login — nunca fica dentro do gestor "de mentira".
let renovando = null
function renovarSessaoUmaVez() {
  if (!renovando) {
    renovando = supabase.auth.refreshSession().finally(() => { setTimeout(() => { renovando = null }, 0) })
  }
  return renovando
}

async function fetchDeOlho(entrada, opcoes) {
  const url = typeof entrada === 'string' ? entrada : entrada?.url
  let r = await fetch(entrada, opcoes)
  if (r.status === 401 && String(url).startsWith(supabaseUrl) && /\/(rest|storage)\/v1\//.test(String(url))) {
    const corpo = await r.clone().text().catch(() => '')
    if (/JWT expired|PGRST30[13]/.test(corpo)) {
      const { data, error } = await renovarSessaoUmaVez().catch(e => ({ data: null, error: e }))
      const token = data?.session?.access_token
      if (token) {
        const h = new Headers(opcoes?.headers)
        h.set('Authorization', `Bearer ${token}`)
        r = await fetch(entrada, { ...opcoes, headers: h })
      } else if (error && (error.name === 'AuthSessionMissingError' || error.name === 'AuthApiError' || [400, 401, 403].includes(error.status))) {
        // Sem rede NAO derruba (isso e erro de fetch, nao de login); so quando o
        // servidor diz que a sessao morreu de vez.
        supabase.auth.signOut().catch(() => {})
      }
    }
  }
  if ((opcoes?.method || 'GET') === 'GET' && r.ok) {
    olhoNoCorte(url, opcoes, r)
  }
  return r
}

export const supabase = createClient(supabaseUrl, supabaseAnonKey, {
  global: { fetch: fetchDeOlho },
})

// Busca TODAS as linhas paginando. O Supabase/PostgREST corta em 1000 linhas por request,
// e sem isso lojas movimentadas perdem linhas silenciosamente (faturamento aparece menor
// do que o real). Passe uma função que MONTA a query (com .order() estável) — ela é chamada
// uma vez por página com .range() aplicado.
// A partir da 2a pagina pergunta VARIAS de uma vez. Era uma esperando a outra:
// o deposito (4 mil itens) gastava 5 idas em fila so pra montar a vitrine, e o
// cliente olhava tela branca no 4G. A ordem do resultado nao muda — o
// Promise.all devolve as respostas na ordem em que foram pedidas.
const PAGINAS_JUNTAS = 4

export async function fetchAll(makeQuery, page = 1000) {
  const primeira = await makeQuery().range(0, page - 1)
  if (primeira.error) return { data: [], error: primeira.error }
  let all = primeira.data ?? []
  if (all.length < page) return { data: all, error: null }

  let from = page
  for (;;) {
    const pedidos = []
    for (let i = 0; i < PAGINAS_JUNTAS; i++) {
      const ini = from + i * page
      pedidos.push(makeQuery().range(ini, ini + page - 1))
    }
    const respostas = await Promise.all(pedidos)
    let acabou = false
    for (const r of respostas) {
      if (r.error) return { data: all, error: r.error }
      const d = r.data ?? []
      all = all.concat(d)
      if (d.length < page) acabou = true
    }
    if (acabou) return { data: all, error: null }
    from += PAGINAS_JUNTAS * page
  }
}

/**
 * Chama uma edge function renovando a sessão se ela tiver vencido.
 *
 * O gestor fica aberto o dia inteiro no balcão. Quando o token expira, todo
 * invoke passa a voltar 401 e a tela só sabe dizer "não enviou" — foi o que
 * aconteceu com a CD Bom às 13:33: a lista de sabores ficou no chat e nunca
 * saiu no WhatsApp, sem ninguém entender por quê.
 *
 * Aqui o 401 vira uma tentativa de renovar o login e uma segunda chamada. Se
 * nem assim for, devolve o erro com a causa escrita, pra tela poder dizer o que
 * a pessoa tem que fazer.
 */
export async function invocarEdge(nome, body) {
  let r = await supabase.functions.invoke(nome, { body })
  const status = r.error?.context?.status ?? r.error?.status
  if (status === 401) {
    const { data } = await supabase.auth.refreshSession()
    if (data?.session) r = await supabase.functions.invoke(nome, { body })
    else return { data: null, error: r.error, sessaoExpirada: true }
  }
  return r
}
