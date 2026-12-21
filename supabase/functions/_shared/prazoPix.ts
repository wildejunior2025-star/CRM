// Quanto tempo o cliente tem pra pagar o PIX do delivery (21/12/2026).
//
// 27 minutos (o código no Mercado Pago vale 30). Perto de fechar (menos de 27
// min pro fim do expediente), 7: senão
// o cliente paga com a loja já fechada e a comida não tem quem faça.
//
// O relógio de ACEITE da loja não tem nada a ver com isto: ele só começa quando
// o Mercado Pago confirma (`aguardando_desde`, no mercadopago-webhook).

export const PRAZO_PIX_MIN = 27
export const PRAZO_PIX_PERTO_DE_FECHAR_MIN = 7

const paraMin = (hm: unknown) => {
  const [h, m] = String(hm ?? '').split(':').map(Number)
  return (h || 0) * 60 + (m || 0)
}

/**
 * agora = minutos desde a meia-noite, no fuso da loja.
 * periodos = faixas de hoje [{i:'18:00', f:'23:00'}]; vazio = sem horário cadastrado.
 */
export function prazoPixEmMinutos(
  agora: number, aberto: boolean, periodos: Array<Record<string, string>>,
): number {
  if (!aberto) return PRAZO_PIX_PERTO_DE_FECHAR_MIN
  if (!periodos.length) return PRAZO_PIX_MIN
  for (const p of periodos) {
    const i = paraMin(p.i), f = paraMin(p.f)
    const dentro = i <= f ? (agora >= i && agora < f) : (agora >= i || agora < f)
    if (!dentro) continue
    const faltam = (f - agora + 1440) % 1440
    return faltam < PRAZO_PIX_MIN ? PRAZO_PIX_PERTO_DE_FECHAR_MIN : PRAZO_PIX_MIN
  }
  // Fora do horário e mesmo assim pedindo (loja aberta na mão): prazo curto.
  return PRAZO_PIX_PERTO_DE_FECHAR_MIN
}
