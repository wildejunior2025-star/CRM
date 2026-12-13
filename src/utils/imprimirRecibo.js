// Recibo de uma conta já fechada, pra térmica (DoChef, 13/12/2026: cliente de
// empresa pedindo comprovante do consumo). NÃO é documento fiscal, e o papel diz.
import { imprimirHtml, aparelhoMovel } from './imprimirCupom'
import { montarPapelCaixaHtml, reais } from './imprimirCaixa'

// Quebra o texto na largura da bobina, sem cortar palavra no meio.
function quebrar(texto, colunas) {
  const linhas = []
  let atual = ''
  for (const p of String(texto).split(/\s+/)) {
    const junto = atual ? atual + ' ' + p : p
    if (junto.length > colunas && atual) { linhas.push(atual); atual = p }
    else atual = junto
  }
  if (atual) linhas.push(atual)
  return linhas
}

export function dadosDoRecibo({ empresa, comanda, quem, rotulo }) {
  const colunas = (() => {
    try { return JSON.parse(localStorage.getItem('painelConfig') || '{}').larguraCupom === '58mm' ? 30 : 40 } catch { return 40 }
  })()
  const dia = new Date(comanda.fechada_at || comanda.created_at).toLocaleDateString('pt-BR')
  const endereco = [empresa?.endereco, empresa?.numero].filter(Boolean).join(', ')
  const cidade = [empresa?.bairro, empresa?.cidade].filter(Boolean).join(' - ')
  const cabecalho = [endereco, cidade, empresa?.cnpj ? 'CNPJ ' + empresa.cnpj : ''].filter(Boolean)
  const texto = `Recebemos de ${quem || '______________________'} o valor de ${reais(comanda.total)} referente ao consumo em ${dia}, ${rotulo}.`
  const itens = (comanda.comanda_itens ?? []).map(i => [
    `${i.quantidade}x ${i.nome}`, reais(Number(i.quantidade) * Number(i.preco_unitario || 0)),
  ])
  const totais = [
    Number(comanda.taxa_servico) > 0 ? ['Taxa de serviço', reais(comanda.taxa_servico)] : null,
    ['TOTAL', reais(comanda.total)],
  ].filter(Boolean)
  return {
    loja: empresa?.nome || '',
    titulo: 'RECIBO',
    blocos: [
      { linhas: cabecalho.flatMap(l => quebrar(l, colunas)).map(l => [l]) },
      { linhas: quebrar(texto, colunas).map(l => [l]) },
      { linhas: [...itens, ...totais] },
      { linhas: [['Emitido em ' + new Date().toLocaleDateString('pt-BR')], ['Este recibo não é documento fiscal.']] },
    ],
    assinatura: empresa?.nome || 'Assinatura',
  }
}

// Devolve 'ok', 'filtrado' (aparelho é impressora da cozinha), 'navegador' ou false.
export async function imprimirRecibo(dados) {
  try {
    const bt = await import('./imprimirBluetooth')
    const via = await bt.imprimirReciboSeConectada(dados)
    if (via) return via
  } catch { /* sem Bluetooth neste aparelho */ }
  const via = await imprimirHtml(montarPapelCaixaHtml(dados), null, { soFrente: true, soApp: aparelhoMovel() })
  return via === 'app' ? 'ok' : via
}
