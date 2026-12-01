// Desconto no frete acima de um valor (mig 0470). A loja define: pedido a partir
// de R$ X (só produtos), desconto (vazio = grátis) e até quantos km (vazio =
// qualquer distância). O banco refaz a conta em frete_promo_vale() — mexeu aqui,
// mexa lá.
//
// distKm é o MESMO km usado na taxa (rua, se a loja cobra pela rua) e arredonda
// pra meia faixa mais perto, como a tabela. Sem saber a distância, loja com
// limite de km não dá o desconto.
export function freteDesconto(loja, { subtotal, taxa, distKm }) {
  const min = Number(loja?.frete_desconto_min) || 0
  const valor = Number(loja?.frete_desconto_valor) || 0
  const km = Number(loja?.frete_desconto_km) || 0
  const sub = Number(subtotal) || 0
  const cheia = Number(taxa) || 0

  const ligada = min > 0
  const semDistancia = km > 0 && distKm == null
  const longe = km > 0 && distKm != null && Math.round(Number(distKm) * 2) / 2 > km
  const atingiu = sub >= min - 0.009
  const vale = ligada && atingiu && !semDistancia && !longe
  const desconto = !vale ? 0 : valor > 0 ? Math.min(valor, cheia) : cheia

  return {
    ligada, vale, longe, semDistancia, km, min, valor,
    gratis: ligada && valor <= 0,
    falta: ligada && !atingiu ? Math.round((min - sub) * 100) / 100 : 0,
    desconto: Math.round(desconto * 100) / 100,
  }
}
