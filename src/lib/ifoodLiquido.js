// Cálculo do LÍQUIDO estimado do iFood (o que a loja recebe de verdade).
//
// As taxas abaixo foram CALIBRADAS com planilhas reais de repasse do iFood
// (dias 15, 16 e 17 de julho/2026). Validação cruzada deu erro < 1% no repasse do dia.
// Enquanto a integração financeira oficial (API de conciliação) não é homologada,
// esta estimativa é o que temos — e bate ~99% com o extrato.
//
// A mordida do iFood tem 2 partes:
//   • Comissão do plano  → ~11,7% sobre o VALOR DOS ITENS, em TODOS os pedidos.
//   • Taxa de transação  → ~4,5% sobre o VALOR PAGO, só nos pedidos pagos ONLINE
//                          (no pago-na-entrega/dinheiro o iFood não processa, não cobra).
export const IFOOD_COMISSAO_PCT  = 0.117
export const IFOOD_TRANSACAO_PCT = 0.0452

// Quem entregou o pedido. A taxa de entrega só volta pra loja quando o motoboy
// é dela (entrega própria). Na "entrega parceira" o iFood cobra o frete do
// cliente e paga o entregador dele — esse dinheiro nunca passa pela loja.
// O pedido traz `ifood_valores.entregue_por` ("MERCHANT" | "IFOOD"); pedidos
// antigos não têm o campo e caem no ajuste da loja (rates.entregaPropria).
export function lojaEntregou(ifoodValores, entregaPropriaPadrao = true) {
  const quem = String(ifoodValores?.entregue_por ?? '').toUpperCase()
  if (quem === 'MERCHANT') return true
  if (quem === 'IFOOD') return false
  return entregaPropriaPadrao !== false
}

// pedidos: lista de pedidos_delivery do iFood, cada um com
//   { subtotal, taxa_entrega, total, ifood_valores: { incentivo_loja, pago_online, entregue_por } }
// rates (opcional): { comissao, transacao, entregaPropria }; sem isso usa o padrão.
export function calcIfoodLiquido(pedidos = [], rates = {}) {
  const PCT_COMISSAO  = Number(rates.comissao)  > 0 ? Number(rates.comissao)  : IFOOD_COMISSAO_PCT
  const PCT_TRANSACAO = Number(rates.transacao) >= 0 && rates.transacao != null ? Number(rates.transacao) : IFOOD_TRANSACAO_PCT
  const ENTREGA_PROPRIA = rates.entregaPropria !== false
  let vendas = 0            // o que os clientes pagaram (bruto)
  let comissao = 0          // comissão sobre os itens (todos os pedidos)
  let transacao = 0         // taxa de transação (só online)
  let repasse = 0           // líquido que cai na conta do iFood (online + acerto dos pagos na entrega)
  let acertoEntrega = 0     // dos pagos na entrega: incentivo do iFood − comissão − taxa de serviço
  let recebidoEntrega = 0   // BRUTO recebido na mão (pago na entrega) — pra bater o caixa
  let comissaoEntrega = 0   // comissão desses pedidos, que o iFood cobra depois
  // Quebra do repasse (só online, que é o que o iFood deposita) pra mostrar igual ao portal
  let vendasOnline = 0      // itens + entrega própria (online)
  let promocoesOnline = 0   // cupons que a loja bancou (online)
  let comissaoOnline = 0    // comissão + transação (online)
  let freteIfood = 0        // frete que ficou com o entregador do iFood (não é da loja)
  let temEntregaIfood = false
  const entregaForma = {}   // quebra do "na entrega" por forma: { dinheiro:{qtd,total}, debito:{...}, ... }

  for (const p of pedidos) {
    const itens  = Number(p.subtotal || 0)
    const teBruto = Number(p.taxa_entrega || 0)
    const iv     = p.ifood_valores || {}
    const il     = Number(iv.incentivo_loja || 0)
    const pago   = Number(p.total || 0)
    const online = !!iv.pago_online
    // Frete só entra no que a loja recebe se o motoboy for dela.
    const daLoja = lojaEntregou(iv, ENTREGA_PROPRIA)
    const te     = daLoja ? teBruto : 0
    if (!daLoja) { freteIfood += teBruto; temEntregaIfood = true }

    const com   = PCT_COMISSAO * itens
    const trans = online ? PCT_TRANSACAO * pago : 0

    vendas    += pago
    comissao  += com
    transacao += trans

    if (online) {
      // repasse = itens + taxa de entrega (só se a loja entregou) − incentivo da loja − taxas
      repasse += itens + te - il - com - trans
      vendasOnline += itens + te
      promocoesOnline += il
      comissaoOnline += com + trans
    } else {
      recebidoEntrega += pago
      comissaoEntrega += com
      // O cliente pagou menos porque o iFood deu desconto: essa parte o iFood repassa.
      // A taxa de serviço cobrada do cliente fica com o iFood.
      const doIfood = Number(iv.incentivo_ifood || 0)
      const servico = iv.pago_online === false ? Math.max(0, pago - (itens + te - il - doIfood)) : 0
      acertoEntrega += doIfood - com - servico
      repasse += doIfood - com - servico
      const f = p.forma_pagamento || 'outro'
      const b = entregaForma[f] || (entregaForma[f] = { qtd: 0, total: 0 })
      b.qtd += 1; b.total += pago
    }
  }

  const taxasTotal = comissao + transacao
  // Você recebe = o que cai na conta + o que entrou na mão
  const voceRecebe = repasse + recebidoEntrega
  const pctTaxa = vendas > 0 ? Math.round((taxasTotal / vendas) * 100) : 0

  return { vendas, repasse, recebidoEntrega, comissaoEntrega, acertoEntrega, comissao, transacao, taxasTotal, voceRecebe, pctTaxa, entregaForma,
    vendasOnline, promocoesOnline, comissaoOnline, freteIfood, temEntregaIfood }
}

// rótulo amigável da forma de pagamento na entrega
export const FORMA_ENTREGA_LABEL = {
  dinheiro: '💵 Dinheiro',
  debito: '💳 Débito (maquininha)',
  credito: '💳 Crédito (maquininha)',
  outro: 'Outros',
}
