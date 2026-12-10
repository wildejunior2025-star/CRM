// Pix ITAÚ (API Pix padrão Banco Central, programa Conectados) — mig 0478.
//
// Toda chamada ao Itaú SAI PELA PONTE (Fly.io, itau-saida.fwcinter.com):
//   * o Itaú exige certificado (mTLS) também quando a FWC chama; o certificado
//     fica SÓ na ponte, nunca no Supabase;
//   * a ponte tem IP fixo (137.66.53.236), caso o Itaú peça pra cadastrar.
// A ponte só aceita quem manda a senha x-ponte-segredo (ITAU_PONTE_SEGREDO).
//
// Caminhos na ponte (ela repassa pro Itaú do ambiente certo):
//   POST {SAIDA}/{ambiente}/token           → sts.itau.com.br/api/oauth/token
//   *    {SAIDA}/{ambiente}/pix/<caminho>   → pix-pj.api.itau.com/regulatorio-pix/v2/<caminho>
// x-itau-client-id vai junto: se o Itaú usar certificado por loja, a ponte escolhe por ele.
//
// O client_secret só existe em memória durante a chamada; nada aqui vai pra log.

const SAIDA   = Deno.env.get('ITAU_SAIDA_URL') ?? 'https://itau-saida.fwcinter.com'
const SEGREDO = Deno.env.get('ITAU_PONTE_SEGREDO') ?? ''

export type Ambiente = 'homologacao' | 'producao'
export type CredItau = { conta_id: string; ambiente: Ambiente; client_id: string; client_secret: string; chave_pix: string }

export class ErroItau extends Error {
  constructor(public status: number, msg: string, public detalhe?: unknown) { super(msg) }
}

// deno-lint-ignore no-explicit-any
type SB = any

// Credencial ativa da loja (cofre). null = loja não conectada ao Itaú.
export async function credItau(sb: SB, empresaId: string): Promise<CredItau | null> {
  const { data, error } = await sb.rpc('itau_credencial', { p_empresa_id: empresaId })
  if (error) { console.error('[itau] credencial:', error.message); return null }
  const c = Array.isArray(data) ? data[0] : data
  return c?.client_secret ? c as CredItau : null
}

function cabecalhosPonte(cred: CredItau): Record<string, string> {
  return { 'x-ponte-segredo': SEGREDO, 'x-itau-client-id': cred.client_id }
}

// Token dura ~300 s no Itaú. Guardado só na memória desta instância da função.
const tokens = new Map<string, { token: string; vence: number }>()

async function tokenItau(cred: CredItau): Promise<string> {
  const chave = cred.ambiente + ':' + cred.client_id
  const t = tokens.get(chave)
  if (t && t.vence > Date.now() + 20_000) return t.token

  const r = await fetch(`${SAIDA}/${cred.ambiente}/token`, {
    method: 'POST',
    headers: { ...cabecalhosPonte(cred), 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: cred.client_id, client_secret: cred.client_secret }),
    signal: AbortSignal.timeout(10_000),
  })
  const corpo = await r.json().catch(() => ({}))
  if (!r.ok || !corpo?.access_token) {
    // Nunca logar o corpo inteiro (pode ecoar dados da credencial).
    console.error('[itau] token recusado', cred.ambiente, r.status, corpo?.error ?? corpo?.codigo ?? '')
    throw new ErroItau(r.status, r.status === 503 ? 'O Pix Itaú ainda está em implantação.' : 'O Itaú recusou o acesso da loja.')
  }
  tokens.set(chave, { token: corpo.access_token, vence: Date.now() + Number(corpo.expires_in ?? 300) * 1000 })
  return corpo.access_token
}

async function chamarPix(cred: CredItau, metodo: string, caminho: string, corpo?: unknown) {
  const token = await tokenItau(cred)
  const r = await fetch(`${SAIDA}/${cred.ambiente}/pix/${caminho}`, {
    method: metodo,
    headers: {
      ...cabecalhosPonte(cred),
      'Authorization': `Bearer ${token}`,
      'x-itau-apikey': cred.client_id,
      'x-itau-correlationID': crypto.randomUUID(),
      ...(corpo === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: corpo === undefined ? undefined : JSON.stringify(corpo),
    signal: AbortSignal.timeout(12_000),
  })
  const txt = await r.text()
  // deno-lint-ignore no-explicit-any
  let dados: any = null
  try { dados = txt ? JSON.parse(txt) : null } catch { dados = { bruto: txt.slice(0, 300) } }
  if (!r.ok) {
    const msg = dados?.detail ?? dados?.mensagem ?? dados?.title ?? `Itaú respondeu ${r.status}`
    console.error('[itau]', metodo, caminho.split('/')[0], r.status, String(msg).slice(0, 200))
    throw new ErroItau(r.status, r.status === 503 ? 'O Pix Itaú ainda está em implantação.' : String(msg), dados)
  }
  return dados
}

// txid: 26 a 35 letras/números (Bacen). UUID sem traços = 32.
export const novoTxid = () => crypto.randomUUID().replace(/-/g, '')

// Cobrança imediata (PUT /cob/{txid}). Valor travado (modalidadeAlteracao 0).
export function criarCob(cred: CredItau, txid: string, valor: number, segundos: number, descricao: string) {
  return chamarPix(cred, 'PUT', `cob/${txid}`, {
    calendario: { expiracao: segundos },
    valor: { original: valor.toFixed(2), modalidadeAlteracao: 0 },
    chave: cred.chave_pix,
    solicitacaoPagador: descricao.slice(0, 140),
  })
}

// status: ATIVA | CONCLUIDA | REMOVIDA_PELO_USUARIO_RECEBEDOR | REMOVIDA_PELO_PSP
export function consultarCob(cred: CredItau, txid: string) {
  return chamarPix(cred, 'GET', `cob/${txid}`)
}

export function cancelarCob(cred: CredItau, txid: string) {
  return chamarPix(cred, 'PATCH', `cob/${txid}`, { status: 'REMOVIDA_PELO_USUARIO_RECEBEDOR' })
}

// Aviso de Pix pago: o Itaú chama {url}/pix. Uma URL por chave da loja.
export function cadastrarWebhookPix(cred: CredItau, url: string) {
  return chamarPix(cred, 'PUT', `webhook/${encodeURIComponent(cred.chave_pix)}`, { webhookUrl: url })
}

export function urlAvisoPix(ambiente: Ambiente) {
  return ambiente === 'producao'
    ? 'https://itau.fwcinter.com/pix-recebido'
    : 'https://itau-homolog.fwcinter.com/pix-recebido'
}

// Cadastra o aviso de Pix pago da loja na primeira cobrança (e marca no banco).
// Falhar aqui não impede a cobrança: o botão "conferir" da tela continua valendo.
export async function garantirWebhookPix(sb: SB, cred: CredItau) {
  const { data: conta } = await sb.from('itau_contas').select('webhook_pix_em').eq('id', cred.conta_id).maybeSingle()
  if (conta?.webhook_pix_em) return
  try {
    await cadastrarWebhookPix(cred, urlAvisoPix(cred.ambiente))
    await sb.from('itau_contas').update({ webhook_pix_em: new Date().toISOString() }).eq('id', cred.conta_id)
  } catch (e) {
    console.error('[itau] não cadastrou o aviso de Pix pago:', (e as Error).message)
  }
}
