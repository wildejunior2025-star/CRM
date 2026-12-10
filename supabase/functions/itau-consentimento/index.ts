import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'

// ITAU-CONSENTIMENTO (mig 0478) — a loja autorizou a FWC no app Itaú Empresas
// (ou mudou / tirou a autorização), e o Itaú avisa aqui.
//
// O Itaú NÃO chama esta função direto: ele chama a "ponte Itaú" (Fly.io,
// itau.fwcinter.com), que confere o certificado do Itaú (mTLS) e repassa o
// aviso pra cá com dois cabeçalhos:
//   x-ponte-segredo : senha combinada entre a ponte e esta função (secret
//                     ITAU_PONTE_SEGREDO). Sem ela, nada é gravado.
//   x-itau-ambiente : homologacao | producao (cada ambiente tem o seu caminho
//                     na ponte, pra o cliente fictício do teste nunca virar real).
// Publicada com --no-verify-jwt (a ponte não tem JWT do Supabase).
//
// Corpo (PDF Bolecode v1.0.0, cap. 7): razao_social_cliente, numero_cnpj_cliente,
// client_id, client_secret, chave, acao (EMITIDO | ALTERADO | REVOGADO), mensagem.
// Respostas, no formato que o Itaú pede: 200 sem corpo = recebido; 400/422 =
// dado errado (o Itaú não repete); 5xx = falha nossa (o Itaú tenta até 3 vezes).
//
// O client_secret NUNCA aparece em log: vai direto pro cofre pela função do banco.

const SUPABASE_URL  = Deno.env.get('SUPABASE_URL')!
const SUPABASE_KEY  = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
const PONTE_SEGREDO = Deno.env.get('ITAU_PONTE_SEGREDO') ?? ''

const json = (status: number, body?: unknown) =>
  new Response(body === undefined ? null : JSON.stringify(body), {
    status, headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
  })
const erro = (status: number, codigo: string, mensagem: string, erros?: { campo: string; mensagem: string }[]) =>
  json(status, erros ? { codigo, mensagem, erros } : { codigo, mensagem })

// Comparação em tempo constante (não deixa adivinhar a senha pelo tempo de resposta).
function mesmoSegredo(a: string, b: string): boolean {
  const ea = new TextEncoder().encode(a), eb = new TextEncoder().encode(b)
  if (ea.length !== eb.length || ea.length === 0) return false
  let d = 0
  for (let i = 0; i < ea.length; i++) d |= ea[i] ^ eb[i]
  return d === 0
}

const texto = (v: unknown) => (typeof v === 'string' ? v.trim() : '')

Deno.serve(async (req) => {
  if (req.method !== 'POST') return erro(405, 'METHOD_NOT_ALLOWED', 'Use POST.')

  // 1. Só a ponte entra.
  if (!PONTE_SEGREDO || !mesmoSegredo(req.headers.get('x-ponte-segredo') ?? '', PONTE_SEGREDO)) {
    console.warn('[itau-consentimento] chamada sem a senha da ponte')
    return erro(401, 'UNAUTHORIZED', 'Não autorizado.')
  }
  const ambiente = req.headers.get('x-itau-ambiente') ?? ''
  if (ambiente !== 'homologacao' && ambiente !== 'producao') {
    return erro(400, 'BAD_REQUEST', 'Ambiente inválido.')
  }

  // 2. Confere os campos.
  const corpo = await req.json().catch(() => null)
  if (!corpo || typeof corpo !== 'object') return erro(400, 'BAD_REQUEST', 'Requisição inválida.')

  const d = {
    razao:   texto(corpo.razao_social_cliente),
    cnpj:    texto(corpo.numero_cnpj_cliente).replace(/\D/g, ''),
    cid:     texto(corpo.client_id),
    secret:  texto(corpo.client_secret),
    chave:   texto(corpo.chave),
    acao:    texto(corpo.acao).toUpperCase(),
    msg:     texto(corpo.mensagem),
  }
  const faltando: { campo: string; mensagem: string }[] = []
  if (!d.razao) faltando.push({ campo: 'razao_social_cliente', mensagem: 'Campo obrigatório' })
  if (d.cnpj.length !== 14) faltando.push({ campo: 'numero_cnpj_cliente', mensagem: 'CNPJ deve ter 14 dígitos' })
  if (!d.cid) faltando.push({ campo: 'client_id', mensagem: 'Campo obrigatório' })
  if (!d.chave) faltando.push({ campo: 'chave', mensagem: 'Campo obrigatório' })
  if (!['EMITIDO', 'ALTERADO', 'REVOGADO'].includes(d.acao)) {
    faltando.push({ campo: 'acao', mensagem: 'Valores possíveis: EMITIDO, ALTERADO, REVOGADO' })
  }
  if (d.acao !== 'REVOGADO' && !d.secret) faltando.push({ campo: 'client_secret', mensagem: 'Campo obrigatório' })
  if (faltando.length) {
    console.warn('[itau-consentimento] campos inválidos', ambiente, d.acao, faltando.map(f => f.campo).join(','))
    return erro(400, 'BAD_REQUEST', 'Requisição inválida.', faltando)
  }

  // 3. Grava (o segredo vai pro cofre dentro do banco).
  try {
    const sb = createClient(SUPABASE_URL, SUPABASE_KEY)
    const { data, error } = await sb.rpc('itau_registrar_consentimento', {
      p_ambiente: ambiente, p_cnpj: d.cnpj, p_razao_social: d.razao, p_chave: d.chave,
      p_client_id: d.cid, p_client_secret: d.secret || null, p_acao: d.acao, p_mensagem: d.msg,
    })
    if (error) {
      console.error('[itau-consentimento] erro no banco', error.code, error.message)
      return erro(503, 'SERVICE_UNAVAILABLE', 'Servidor temporariamente indisponível.')
    }
    if (!data?.ok) {
      console.warn('[itau-consentimento] recusado pelo banco', data?.motivo)
      return erro(422, 'UNPROCESSABLE_ENTITY', 'Dados não aceitos: ' + (data?.motivo ?? 'motivo desconhecido'))
    }
    console.log('[itau-consentimento]', ambiente, d.acao, 'CNPJ', d.cnpj, '→', data.resultado,
                data.empresa_id ? 'loja ' + data.empresa_id : 'sem loja')
    return json(200)
  } catch (e) {
    console.error('[itau-consentimento] falha', (e as Error)?.message)
    return erro(503, 'SERVICE_UNAVAILABLE', 'Servidor temporariamente indisponível.')
  }
})
