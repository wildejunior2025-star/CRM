import { useState, useEffect, useCallback, useMemo, useRef } from 'react'
import { useSearchParams } from 'react-router-dom'
import { useAuth } from '../hooks/useAuth'
import { supabase, fetchAll } from '../lib/supabaseClient'
import { exigeCodigoEntrega, novoCodigoEntrega } from '../lib/codigoEntrega'
import { separarItem } from '../lib/itensPedido'
import { partesPagamento, ehDividido, partePaga, aCobrarNaEntrega, trocoALevar, nomeForma, textoPagamento, ehFiado } from '../lib/pagamentoPartes'
import ModalTaxaMotoboy from '../components/ModalTaxaMotoboy'
import { rastreioNativoDisponivel, permissoesRastreio, pedirPermissoesRastreio, temLocalizacaoSempre, abrirAjustesDoApp, iniciarRastreio, pararRastreio } from '../lib/appNativo'
import { partesCobranca } from '../lib/cobrancaEntregador'
import { descontosDoEntregador, descontoDoPedido, ganhoDaCorrida, rotuloDoDesconto, textoDoDesconto, temValorDigitado, rotuloValorEntregador } from '../lib/descontoEntrega'

// Cada aba tem seu endereço (/entregas?aba=minhas). O motoqueiro sai pro Waze,
// pro iFood, atende o telefone — e quando volta o celular já descarregou a
// página. Com a aba só na memória ele caía sempre em "Disponíveis" e achava
// que os pedidos que tinha aceitado haviam sumido.
const ABAS = ['disponiveis', 'minhas', 'historico']
const ABA_LEMBRADA = 'entregador-aba'

const SUPABASE_URL = 'https://ycytrsqdvrviihkqfvno.supabase.co'
const SUPABASE_ANON_KEY = import.meta.env.VITE_SUPABASE_ANON_KEY ?? ''

function fmt(v) {
  return Number(v || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })
}

// Filtro de período por data (created_at). 'tudo' | 'hoje' | '7d' | '30d'.
function dentroDoPeriodo(iso, periodo) {
  if (periodo === 'tudo' || !iso) return true
  const d = new Date(iso).getTime()
  if (periodo === 'hoje') { const s = new Date(); s.setHours(0, 0, 0, 0); return d >= s.getTime() }
  if (periodo === '7d') return d >= Date.now() - 7 * 86400000
  if (periodo === '30d') return d >= Date.now() - 30 * 86400000
  return true
}

// Tempo decorrido e atraso — igual ao gestor, pro motoqueiro ver quanto tá na cozinha.
function minutosDesde(iso) {
  if (!iso) return null
  const m = Math.floor((Date.now() - new Date(iso).getTime()) / 60000)
  return m < 0 ? 0 : m
}
function tempoDecorridoTxt(iso) {
  const m = minutosDesde(iso)
  if (m == null) return ''
  if (m < 1) return 'agora'
  if (m < 60) return `há ${m} min`
  const h = Math.floor(m / 60), r = m % 60
  return r ? `há ${h}h${r}min` : `há ${h}h`
}
const ATRASO_PADRAO_MIN = 40
function pedidoAtrasado(p) {
  if (!['confirmado', 'em_preparo', 'pronto'].includes(p.status)) return false
  if (p.pronto_previsto_at) return Date.now() > new Date(p.pronto_previsto_at).getTime()
  const m = minutosDesde(p.created_at)
  return m != null && m > ATRASO_PADRAO_MIN
}

function enderecoTexto(p) {
  return [p.endereco_rua, p.endereco_numero, p.endereco_bairro, p.endereco_cidade]
    .filter(Boolean).join(', ')
}

// Texto pro Google GEOCODIFICAR (≠ do texto que aparece na tela). Endereço curto
// tipo "FRANCISCO DE BASTOS, São gonçalo" o Maps não acha e derruba a rota toda;
// completar com ESTADO + país dá o contexto que falta pra ele achar.
//
// NÃO caia pra cidade da loja quando o pedido não tem cidade: muito bairro do
// cadastro é na verdade uma cidade vizinha (o "São gonçalo" daqui é São Gonçalo
// do Amarante, não Natal). Chutar "Natal" faz o Maps não achar NADA — testado.
function enderecoBusca(p, empresa) {
  const partes = [p.endereco_rua, p.endereco_numero, p.endereco_bairro, p.endereco_cidade, empresa?.estado, 'Brasil']
  return partes.filter(Boolean).join(', ')
}

// Ponto pra rota: prefere COORDENADAS (GPS) — nunca falha em geocodificar, ao
// contrário do texto (um endereço que o Google não acha quebra a rota inteira).
function enderecoPonto(p, empresa) {
  if (p.endereco_lat != null && p.endereco_lng != null) return `${p.endereco_lat},${p.endereco_lng}`
  return enderecoBusca(p, empresa)
}

function mapsUrl(p, empresa) {
  return `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(enderecoPonto(p, empresa))}`
}

// Ponto de partida da rota: GPS do motoqueiro se ele deu permissão, senão a LOJA.
// Sem origem explícita o Maps abre com "Local onde se encontra" vazio, preenche
// as paradas e NÃO traça o caminho — que é exatamente o bug que o Wilde viu.
function origemRota(minhaPos, empresa) {
  if (minhaPos) return `${minhaPos.lat},${minhaPos.lng}`
  if (empresa?.latitude && empresa?.longitude) return `${empresa.latitude},${empresa.longitude}`
  if (empresa?.endereco) return [empresa.endereco, empresa.cidade, empresa.estado, 'Brasil'].filter(Boolean).join(', ')
  return null
}

// Pedido que pode virar parada na rota: só ENTREGA com endereço de verdade.
// Retirada tem "endereço" tipo "Retirada na loja / Retirada" — vira uma parada
// lixo que o Maps não acha e derruba a rota inteira.
function entraNaRota(p) {
  if ((p.tipo_entrega || 'entrega') === 'retirada') return false
  return p.endereco_lat != null || Boolean(enderecoTexto(p))
}

// ─── Endereço que o mapa não acha ────────────────────────────────────────────
// Uma parada que o mapa não encontra derruba a rota INTEIRA — o Maps abre e não
// traça nada. Em vez de o motoqueiro descobrir isso na hora, a gente confere
// antes e avisa no card, pra ele poder tirar esse pedido da rota.
//
// Só checa quem NÃO tem coordenada salva: com coordenada não existe o que errar.
//
// Duas armadilhas, as duas vistas em endereço real da Zebu:
//  1) FALSO ALARME — "Av. Bacharel Tomaz Landim, 2466, Igapó, São Gonçalo do
//     Amarante" falha, mas o nº 3010 da MESMA avenida com cidade "Natal" passa:
//     o cliente misturou bairro de Natal com cidade vizinha. Por isso, se a
//     busca completa falhar, tenta de novo mais solta (sem número, sem cidade).
//  2) ACHOU ERRADO — "CASA DE JK" retorna "Casa Forte, Assu", a ~200 km. Vinha
//     como "ok" e mandaria o motoqueiro pro outro lado do estado. Por isso o
//     ponto achado também é conferido pela DISTÂNCIA até a loja.
async function buscarPonto(q, signal) {
  const res = await fetch(
    `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(q)}&format=json&limit=1`,
    { signal }
  )
  if (!res.ok) throw new Error('busca falhou')
  const d = await res.json()
  if (!Array.isArray(d) || !d.length) return null
  return { lat: parseFloat(d[0].lat), lng: parseFloat(d[0].lon) }
}

async function conferirEndereco(p, empresa, signal) {
  const uf = empresa?.estado
  // Da mais específica pra mais solta. Sem número costuma achar a rua inteira,
  // que já basta pra saber que o endereço existe.
  const tentativas = [
    [p.endereco_rua, p.endereco_numero, p.endereco_bairro, p.endereco_cidade, uf, 'Brasil'],
    [p.endereco_rua, p.endereco_bairro, p.endereco_cidade, uf, 'Brasil'],
    // Sem o BAIRRO: é o campo que o cliente mais erra ("Igapó" é bairro de Natal,
    // mas vem com cidade São Gonçalo). Só a rua + cidade costuma achar.
    [p.endereco_rua, p.endereco_cidade, uf, 'Brasil'],
    [p.endereco_rua, p.endereco_bairro, uf, 'Brasil'],
  ].map(partes => partes.filter(Boolean).join(', ')).filter(q => q && q !== `${uf}, Brasil`)
  if (!tentativas.length) return 'nao_achado'

  let ponto = null
  try {
    for (const q of [...new Set(tentativas)]) {
      ponto = await buscarPonto(q, signal)
      if (ponto) break
      await new Promise(r => setTimeout(r, 1200)) // respeita o limite do serviço
    }
  } catch {
    return 'erro' // sem internet / abortado: não acusa o endereço à toa
  }
  if (!ponto) return 'nao_achado'

  // Achou — mas achou ONDE? Fora de um limite generoso em volta da loja, o mais
  // provável é ter caído numa rua de nome parecido em outra cidade.
  const lojaLat = Number(empresa?.latitude), lojaLng = Number(empresa?.longitude)
  if (Number.isFinite(lojaLat) && Number.isFinite(lojaLng)) {
    const raio = Number(empresa?.raio_entrega_km) > 0 ? Number(empresa.raio_entrega_km) : 15
    const limite = Math.max(raio * 3, 25) // folga grande: só pega erro grosseiro
    const km = haversineKm(lojaLat, lojaLng, ponto.lat, ponto.lng)
    if (km > limite) return 'longe'
  }
  return 'ok'
}

// ─── Ordem das paradas ───────────────────────────────────────────────────────
// O Google NÃO reordena: "waypoints are displayed in the same order they are
// listed in the URL". Como a lista saía em ordem de CHEGADA do pedido, a rota
// zigue-zagueava e o motoqueiro reordenava na mão. Aqui a gente ordena antes.

function haversineKm(lat1, lng1, lat2, lng2) {
  const R = 6371, rad = Math.PI / 180
  const dLat = (lat2 - lat1) * rad, dLng = (lng2 - lng1) * rad
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLng / 2) ** 2
  return 2 * R * Math.asin(Math.sqrt(a))
}

function coordDe(p) {
  if (p.endereco_lat == null || p.endereco_lng == null) return null
  const lat = Number(p.endereco_lat), lng = Number(p.endereco_lng)
  return Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng } : null
}

// Distância total do caminho aberto origem → p1 → p2 → ... (não volta pra origem:
// o motoqueiro não precisa retornar à loja no fim).
function custoCaminho(origem, seq) {
  let total = 0, ant = origem
  for (const c of seq) { total += haversineKm(ant.lat, ant.lng, c.lat, c.lng); ant = c }
  return total
}

// Vizinho mais próximo: pega sempre a parada mais perto da anterior.
function vizinhoMaisProximo(itens, origem, forcarPrimeiro) {
  const restantes = [...itens], ordem = []
  let atual = origem
  if (forcarPrimeiro != null) {
    const k = restantes.splice(forcarPrimeiro, 1)[0]
    ordem.push(k); atual = k.coord
  }
  while (restantes.length) {
    let melhor = 0, melhorD = Infinity
    restantes.forEach((it, i) => {
      const d = haversineKm(atual.lat, atual.lng, it.coord.lat, it.coord.lng)
      if (d < melhorD) { melhorD = d; melhor = i }
    })
    const escolhido = restantes.splice(melhor, 1)[0]
    ordem.push(escolhido)
    atual = escolhido.coord
  }
  return ordem
}

// 2-opt: inverte trechos enquanto isso encurtar o caminho (desfaz cruzamento).
function doisOpt(inicial, origem) {
  let ordem = inicial, melhorou = true, voltas = 0
  while (melhorou && voltas < 30) {
    melhorou = false; voltas++
    for (let i = 0; i < ordem.length - 1; i++) {
      for (let j = i + 1; j < ordem.length; j++) {
        const teste = [...ordem.slice(0, i), ...ordem.slice(i, j + 1).reverse(), ...ordem.slice(j + 1)]
        if (custoCaminho(origem, teste.map(t => t.coord)) < custoCaminho(origem, ordem.map(t => t.coord)) - 1e-9) {
          ordem = teste; melhorou = true
        }
      }
    }
  }
  return ordem
}

// Melhor ordem das paradas. Em LINHA RETA (ignora mão única, rio, ponte), mas
// com ≤10 paradas resolve o zigue-zague, que é o que doía.
//
// Multi-start: o vizinho-mais-próximo puro trava na 1ª escolha gulosa (às vezes
// compensa começar pela parada LONGE e voltar varrendo). Então testa começando
// por cada parada e fica com a melhor. Com 8 paradas reais da Zebu isso bateu a
// ordem ótima da força bruta em 3ms — o guloso sozinho ficava 5% atrás.
function melhorOrdem(itens, origem) {
  if (itens.length < 2) return itens
  let melhor = null, melhorCusto = Infinity
  for (let inicio = -1; inicio < itens.length; inicio++) {
    const candidata = doisOpt(vizinhoMaisProximo(itens, origem, inicio < 0 ? null : inicio), origem)
    const c = custoCaminho(origem, candidata.map(x => x.coord))
    if (c < melhorCusto) { melhorCusto = c; melhor = candidata }
  }
  return melhor
}

// Origem em COORDENADA pra calcular distância (≠ de origemRota, que devolve o
// texto pro link). Sem coordenada não dá pra ordenar: mantém a ordem de chegada.
function origemCoord(minhaPos, empresa) {
  if (minhaPos) return { lat: Number(minhaPos.lat), lng: Number(minhaPos.lng) }
  if (empresa?.latitude && empresa?.longitude) return { lat: Number(empresa.latitude), lng: Number(empresa.longitude) }
  return null
}

// Paradas na ordem em que o motoqueiro deve seguir. Quem NÃO tem coordenada
// salva (pedido antigo) não dá pra posicionar no mapa: vai pro FIM, na ordem de
// chegada — some sozinho conforme os pedidos novos, que já gravam GPS, entram.
function pedidosOrdenados(pedidos, minhaPos, empresa) {
  const comGps = [], semGps = []
  for (const p of pedidos) {
    const coord = coordDe(p)
    if (coord) comGps.push({ pedido: p, coord }); else semGps.push(p)
  }
  const origem = origemCoord(minhaPos, empresa)
  if (!origem || comGps.length < 2) return [...comGps.map(x => x.pedido), ...semGps]
  return [...melhorOrdem(comGps, origem).map(x => x.pedido), ...semGps]
}

// Rota única com várias paradas (E1). A última entrega é o destino e as do meio
// vão em waypoints (separados por "|" cru — o navegador codifica; %7C já
// codificado o app não entende). Máx. 10 (limite do link do Maps).
function rotaMultiplaUrl(pedidos, empresa, minhaPos) {
  const ordenados = pedidosOrdenados(pedidos.filter(entraNaRota), minhaPos, empresa)
  // Remove pontos repetidos (ex.: 2 pedidos pro mesmo endereço). O Set mantém a
  // ordem de inserção, então a sequência calculada acima é preservada.
  const pontos = [...new Set(ordenados.map(p => enderecoPonto(p, empresa)).filter(Boolean))].slice(0, 10)
  if (pontos.length === 0) return null
  const destino = encodeURIComponent(pontos[pontos.length - 1])
  const meio = pontos.slice(0, -1).map(e => encodeURIComponent(e))
  let url = `https://www.google.com/maps/dir/?api=1&travelmode=driving&destination=${destino}`
  const origem = origemRota(minhaPos, empresa)
  if (origem) url += `&origin=${encodeURIComponent(origem)}`
  if (meio.length) url += `&waypoints=${meio.join('|')}`
  return url
}
// Nº de paradas ÚNICAS (endereços distintos) — pro rótulo do botão "Rota de todas".
function paradasUnicas(pedidos, empresa) {
  return new Set(pedidos.filter(entraNaRota).map(p => enderecoPonto(p, empresa)).filter(Boolean)).size
}

// Só dígitos para o link do WhatsApp (wa.me abre a conversa, não gasta crédito).
function soDigitos(tel) {
  return String(tel || '').replace(/\D/g, '')
}

// O wa.me exige o código do país. O telefone do cliente vem como o digitaram
// ("84999120349"), e sem o 55 o WhatsApp lia "+84" (Vietnã) e dizia que o número
// não estava no WhatsApp: o motoqueiro não conseguia chamar o cliente.
function digitosWhatsapp(tel) {
  const d = soDigitos(tel)
  if (!d) return ''
  return d.length <= 11 || !d.startsWith('55') ? '55' + d : d
}

// Diz pro motoqueiro se ele PRECISA cobrar ou se já está pago.
// Pré-pago (verde): "online" (pago no app do iFood) e PIX confirmado.
// Cobrar na entrega (laranja): dinheiro, cartão/crédito/débito (maquininha), vale
// — inclusive quando vem do iFood como "via loja" (o cliente paga na entrega).
function pagamentoInfo(p) {
  // Duas formas (mig 0274): diz QUANTO cobrar e em quê — "COBRAR R$ 30 NA
  // ENTREGA · Dinheiro R$ 30 + PIX R$ 20 (já pago)". Sem isso ele via uma
  // forma só e cobrava o pedido inteiro.
  if (ehDividido(p)) {
    const falta = aCobrarNaEntrega(p)
    const detalhe = partesPagamento(p)
      .map(x => `${nomeForma(x.forma)} ${fmt(x.valor)}${partePaga(p, x) ? ' (já pago)' : ''}`)
      .join(' + ')
    if (falta > 0) return { pago: false, titulo: `COBRAR ${fmt(falta)} NA ENTREGA`, detalhe, cor: '#f59e0b' }
    const temFiado = partesPagamento(p).some(x => ehFiado(x.forma))
    return { pago: true, titulo: temFiado ? 'NÃO COBRAR' : 'JÁ PAGO', detalhe, cor: '#16a34a' }
  }
  const forma = p.forma_pagamento
  // Fiado: a loja pendurou antes de o pedido sair. Ele entrega e não cobra nada
  // na porta — a dívida já está lançada no nome do cliente.
  if (ehFiado(forma)) {
    return { pago: true, titulo: 'NÃO COBRAR', detalhe: 'Fiado', cor: '#16a34a' }
  }
  const ehIfood = p.origem === 'ifood'
  const sufIfood = ehIfood ? ' (via iFood)' : ''
  if (forma === 'dinheiro') {
    return { pago: false, titulo: 'COBRAR NA ENTREGA', detalhe: 'Dinheiro' + sufIfood, cor: '#f59e0b' }
  }
  if (['cartao', 'cartão', 'credito', 'debito'].includes(forma)) {
    const nome = forma === 'debito' ? 'Débito' : forma === 'credito' ? 'Crédito' : 'Cartão'
    return { pago: false, titulo: 'COBRAR NA ENTREGA', detalhe: nome + (ehIfood ? ' (via iFood)' : ' (maquininha)'), cor: '#f59e0b' }
  }
  if (['pluxee', 'alelo', 'vr', 'ticket'].includes(forma)) {
    return { pago: false, titulo: 'COBRAR NA ENTREGA', detalhe: ({ pluxee: 'Pluxee', alelo: 'Alelo', vr: 'VR', ticket: 'Ticket' })[forma] + ' (maquininha)', cor: '#f59e0b' }
  }
  if (forma === 'vale') {
    return { pago: false, titulo: 'COBRAR NA ENTREGA', detalhe: 'Vale' + sufIfood, cor: '#f59e0b' }
  }
  if (forma === 'pix') {
    if (p.pix_status === 'pago' || p.mp_payment_status === 'approved') return { pago: true, titulo: 'JÁ PAGO', detalhe: 'PIX confirmado', cor: '#16a34a' }
    return { pago: false, titulo: 'COBRAR NA ENTREGA', detalhe: 'PIX (não confirmado)', cor: '#f59e0b' }
  }
  // PIX na entrega: o cliente paga na porta, na chave da LOJA. O motoqueiro
  // cobra (tem que ver o comprovante), mas não fica com dinheiro nenhum.
  if (forma === 'pix_entrega') {
    return { pago: false, titulo: 'COBRAR NA ENTREGA', detalhe: 'PIX na chave da loja', cor: '#f59e0b' }
  }
  // Pré-pago só quando é "online" (pago no app do iFood). Qualquer outra forma
  // vinda do iFood (ex.: "outro"/método não mapeado) = cobrar na entrega.
  if (ehIfood && forma !== 'online') {
    return { pago: false, titulo: 'COBRAR NA ENTREGA', detalhe: (forma || 'via iFood') + ' (via iFood)', cor: '#f59e0b' }
  }
  return { pago: true, titulo: 'JÁ PAGO', detalhe: ehIfood ? 'Pago no iFood' : (forma || 'Pago online'), cor: '#16a34a' }
}

// ── Card de entrega ─────────────────────────────────────────
// Normaliza texto (tira acento, minúsculo) pra comparar nome de produto/categoria.
function normTxt(s) { return (s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase() }
// Palavras que denunciam bebida — fallback caso a lista de produtos não carregue.
// Marca conta tanto quanto o tipo: o iFood manda "Pepsi 200ml", que não tem
// nem "refrigerante" nem "guaraná" no nome.
const BEBIDA_KEYWORDS = /refrigerante|\brefri\b|guaran|antarc|\bcerveja|heineken|\bskol|\bbrahma|itaipava|energetic|red bull|monster|\bbaly|\bsuco|refresco|\bagua\b|\bcoca\b|coca.?cola|\bpepsi|\bfanta|\bsprite|\bsukita|grapette|schweppes|\bkuat|\bdolly|itubaina|\btonica|\bh2o\b|del valle|milk.?shake|\bcha\b|\bvinho|whisky|vodka|\bgin\b|caipirin/

// Palavras que aparecem em bebida E em comida — tamanho, embalagem, sabor. Não
// servem de pista: "laranja" está no suco e no frango ao molho de laranja.
const BEBIDA_PALAVRAS_VAGAS = new Set([
  'lata', 'latas', 'litro', 'litros', 'garrafa', 'garrafas', 'pack', 'fardo', 'unidade',
  'pequena', 'pequeno', 'grande', 'media', 'medio', 'mini', 'copo', 'caixa',
  'gelada', 'gelado', 'gelo', 'zero', 'light', 'diet', 'original', 'tradicional',
  'sabor', 'sabores', 'diversas', 'diversos', 'outros', 'outras', 'natural', 'polpa',
  'fresh', 'black', 'para', 'mais', 'misto', 'verde', 'preto', 'frutas',
  'laranja', 'limao', 'morango', 'maracuja', 'abacaxi', 'manga', 'caju', 'acerola',
  'goiaba', 'graviola', 'cupuacu', 'melancia', 'pessego', 'coco',
])

// Palavras "de marca" de um nome de produto: as que sobram depois de tirar
// tamanho (350ml, 1l), embalagem e sabor. De "Pepsi Cola 1l" sobra pepsi, cola.
function palavrasDeMarca(nome) {
  return normTxt(nome)
    .split(/[^a-z0-9]+/)
    .filter(p => p.length >= 4 && !/^\d/.test(p) && !BEBIDA_PALAVRAS_VAGAS.has(p))
}

// Horário previsto de entrega: no iFood vem do próprio iFood; na loja calcula pelo tempo de entrega.
function previstaEntregaTxt(p, tempoMax) {
  let dt
  if (p.entrega_prevista_at) dt = new Date(p.entrega_prevista_at)
  else {
    const mins = Number(tempoMax) > 0 ? Number(tempoMax) : 45
    dt = new Date(new Date(p.created_at).getTime() + mins * 60000)
  }
  return dt.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })
}

function CardEntrega({ pedido, mine, onAceitar, onSair, onConfirmar, onConfirmarIfood, onDesistir, descontos = null, bebidas = null, exigeCodigo = true, tempoEntregaMax, empresa, ordemRota, totalRota = 0, checagemEndereco, foraDaRota = false, onAlternarRota }) {
  const [codigo, setCodigo] = useState('')
  const [erro, setErro] = useState(null)
  const [ocupado, setOcupado] = useState(false)
  // Loja que pede ao motoboy o valor da corrida (Zebu, teste — mig 0344): o promocional do iFood
  // zera a taxa, e o dono precisa saber quanto pagar a ele por entrega.
  const exigeValor = !!empresa?.entregador_digita_valor
  const [valorTxt, setValorTxt] = useState(
    pedido.valor_entregador != null ? String(Number(pedido.valor_entregador)).replace('.', ',') : '')
  const [erroValor, setErroValor] = useState(null)
  // O campo fica escondido atrás de um botão curto ("＋ Taxa de entrega"): só abre ao tocar.
  const [editandoValor, setEditandoValor] = useState(false)
  const [valorSalvo, setValorSalvo] = useState(
    pedido.valor_entregador != null ? Number(pedido.valor_entregador) : null)

  // Valor que o SISTEMA calculou pra esta corrida (tabela de km da loja — mig 0345). O motoboy só
  // edita se não bater; cada edição fica registrada pro dono e pra gente melhorar o cálculo.
  const [sugerido, setSugerido] = useState(null)
  const [origemValor, setOrigemValor] = useState(pedido.valor_entregador_origem ?? null)
  useEffect(() => {
    if (!exigeValor || !mine || (pedido.tipo_entrega || 'entrega') === 'retirada') return
    let vivo = true
    supabase.rpc('entregador_valor_sugerido', { p_pedido: pedido.id })
      .then(({ data }) => { if (vivo && data != null) setSugerido(Number(data)) })
    return () => { vivo = false }
  }, [exigeValor, mine, pedido.id]) // eslint-disable-line react-hooks/exhaustive-deps
  const valorMostrado = valorSalvo ?? sugerido

  function abrirEditorValor() {
    if (valorMostrado != null) setValorTxt(String(valorMostrado).replace('.', ','))
    setEditandoValor(true)
  }

  // Grava o valor. Vale ao tocar em OK e ao concluir a entrega. Sem nada digitado e sem cálculo do
  // sistema não deixa concluir; com o cálculo, o banco grava ele sozinho ao concluir.
  // Volta true quando pode seguir.
  async function salvarValor() {
    if (!exigeValor) return true
    if (String(valorTxt).trim() === '') {
      if (valorSalvo != null || sugerido != null) return true
      setErroValor('Digite a taxa desta entrega (quanto o dono te paga).')
      setEditandoValor(true)
      return false
    }
    const v = parseFloat(String(valorTxt).replace(',', '.'))
    if (!Number.isFinite(v) || v <= 0) {
      setErroValor('Digite a taxa desta entrega (quanto o dono te paga).')
      setEditandoValor(true)
      return false
    }
    const { error } = await supabase.rpc('entregador_informar_valor', { p_pedido: pedido.id, p_valor: v })
    if (error) { setErroValor(error.message || 'Não consegui salvar a taxa. Tente de novo.'); setEditandoValor(true); return false }
    const arred = Math.round(v * 100) / 100
    setErroValor(null)
    setValorSalvo(arred)
    setOrigemValor(sugerido != null && Math.abs(arred - sugerido) < 0.005 ? 'calculado' : 'motoboy')
    setEditandoValor(false)
    return true
  }
  const [verItens, setVerItens] = useState(false)
  const bebidasNomes = bebidas?.nomes ?? []
  const bebidasIdx = bebidas?.idx ?? new Set()
  const temBebida = bebidasNomes.length > 0
  const endereco = enderecoTexto(pedido)
  const itensPedido = Array.isArray(pedido.itens) ? pedido.itens : []
  const totalItens = itensPedido.reduce((s, it) => s + Number(it.quantidade ?? it.qtd ?? 1), 0)
  const tel = soDigitos(pedido.cliente_telefone)
  const emRota = pedido.status === 'saiu_entrega'
  const naCozinha = pedido.status === 'confirmado' || pedido.status === 'em_preparo'
  const prontoParaSair = pedido.status === 'pronto'
  const cor = !mine ? (naCozinha ? '#d97706' : '#0d9488') : emRota ? '#7c3aed' : '#2563eb'
  const pg = pagamentoInfo(pedido)
  // Troco: troco_para = com quanto o cliente paga; troco a levar = paga − total.
  // (numeric vem como string do banco, por isso o Number()).
  // No pagamento dividido o troco é da PARTE em dinheiro, não do total.
  const parteDinheiro = partesPagamento(pedido).find(x => x.forma === 'dinheiro')
  const ehDinheiro = !!parteDinheiro
  const trocoPara = Number(parteDinheiro?.troco_para || 0)
  const trocoLevar = parteDinheiro ? trocoALevar(parteDinheiro) : 0
  // iFood não expõe o telefone real do cliente: liga num 0800 e digita um ID.
  // Por isso, nos pedidos do iFood some o WhatsApp e o "Ligar" vai no 0800.
  const isIfood = pedido.origem === 'ifood'
  const ifoodId = pedido.ifood_phone_localizer
  // Pedido do iFood que exige o código de confirmação de entrega (F1)
  const precisaCodigoIfood = isIfood && pedido.ifood_requer_codigo
  // iFood mantém o fluxo de sempre; loja só pede código se a config global exigir.
  const pedeCodigo = isIfood || exigeCodigo
  // Link de ligação: no iFood embute o ID no formato que o próprio iFood usa —
  // 0800 + ";" (espera) + ID. Ex: tel:08007054050;51303807. O motoqueiro liga e,
  // quando a gravação pedir, aperta pra enviar o código (não digita os 8 números).
  const telHref = (isIfood && ifoodId)
    ? `tel:${tel};${soDigitos(ifoodId)}`
    : `tel:${tel}`

  function desistir() {
    if (!window.confirm('Largar esta entrega? Ela volta para os outros motoqueiros pegarem.')) return
    run(() => onDesistir(pedido))
  }

  async function run(fn) {
    setOcupado(true)
    await fn()
    setOcupado(false)
  }

  async function confirmar() {
    if (exigeValor) {
      setOcupado(true)
      const okValor = await salvarValor()
      setOcupado(false)
      if (!okValor) return
    }
    // iFood que exige código: valida o código do CLIENTE no iFood (verifyDeliveryCode)
    if (precisaCodigoIfood) {
      if (codigo.trim().length < 2) { setErro('Digite o código do cliente.'); return }
      setErro(null); setOcupado(true)
      const ok = await onConfirmarIfood(pedido, codigo.trim())
      setOcupado(false)
      if (!ok) setErro('Código do iFood não confere. Confira com o cliente.')
      return
    }
    if (pedido.codigo_entrega && codigo.trim() !== String(pedido.codigo_entrega).trim()) {
      setErro('Código incorreto.')
      return
    }
    run(() => onConfirmar(pedido))
  }

  return (
    <div style={{
      background: 'var(--surface, #16161f)', border: '1px solid var(--border, #2a2a3a)',
      borderRadius: 14, padding: 16, borderTop: `4px solid ${cor}`,
    }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
        <span style={{ display: 'inline-flex', alignItems: 'baseline', gap: 7, flexWrap: 'wrap' }}>
          {pedido.origem === 'ifood' && pedido.ifood_display_id ? (
            <>
              <span style={{ fontWeight: 800, fontSize: 18, color: '#ea1d2c' }}>iFood #{pedido.ifood_display_id}</span>
              <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-muted)' }}>#{pedido.numero_pedido ?? pedido.id.slice(-4).toUpperCase()}</span>
            </>
          ) : (
            <span style={{ fontWeight: 800, fontSize: 18, color: 'var(--text)' }}>
              #{pedido.numero_pedido ?? pedido.id.slice(-4).toUpperCase()}
            </span>
          )}
        </span>
        <span style={{ fontSize: 12, fontWeight: 700, padding: '3px 10px', borderRadius: 20, background: `${cor}22`, color: cor }}>
          {!mine ? (naCozinha ? '👨‍🍳 Na cozinha' : '✅ Pronto') : emRota ? 'Em rota' : (prontoParaSair ? 'Aceita · pronto' : 'Aceita · na cozinha')}
        </span>
      </div>

      <div style={{ fontWeight: 700, fontSize: 16, color: 'var(--text)' }}>{pedido.cliente_nome || 'Cliente'}</div>
      {(pedido.tipo_entrega || 'entrega') !== 'retirada' && (
        <div style={{ fontSize: 13, fontWeight: 800, marginTop: 3, color: '#7c3aed' }}>
          🕒 Entregar até {previstaEntregaTxt(pedido, tempoEntregaMax)}
          {pedido.origem === 'ifood' && pedido.entrega_prevista_at && <span style={{ fontWeight: 600, color: 'var(--text-muted)' }}> (iFood)</span>}
        </div>
      )}
      {(naCozinha || prontoParaSair) && (() => {
        const atrasado = pedidoAtrasado(pedido)
        return (
          <div style={{ fontSize: 12.5, fontWeight: 700, marginTop: 3, color: atrasado ? '#ef4444' : 'var(--text-muted)' }}>
            {atrasado ? '⚠️ Em atraso · ' : '⏱ '}{tempoDecorridoTxt(pedido.created_at)} na cozinha
          </div>
        )
      })()}
      <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 8, margin: '4px 0 10px' }}>
        <div style={{ flex: 1 }}>
          {/* Posição na rota: a MESMA sequência que o botão "Rota de todas" abre
              no Maps. Sem isso o motoqueiro via a rota otimizada no mapa e os
              cards em ordem de chegada — dois roteiros diferentes na mão dele. */}
          {ordemRota > 0 && totalRota > 1 && (
            <div style={{ fontSize: 12, fontWeight: 800, color: '#0d9488', marginBottom: 3 }}>
              🧭 {ordemRota}ª parada de {totalRota}
              {ordemRota === 1 && <span style={{ fontWeight: 700, color: 'var(--text-muted)' }}> · mais perto de você</span>}
            </div>
          )}
          {foraDaRota && (
            <div style={{ fontSize: 12, fontWeight: 800, color: 'var(--text-muted)', marginBottom: 3 }}>
              ⛔ Fora da rota · você entrega por fora
            </div>
          )}
          <div style={{ fontSize: 14, color: 'var(--text-muted)' }}>📍 {endereco}</div>
          {/* Complemento / ponto de referência (apto, bloco, "casa dos fundos"...) — o motoqueiro
              precisava olhar na comanda impressa porque não aparecia aqui. */}
          {pedido.endereco_complemento && (
            <div style={{ fontSize: 13.5, fontWeight: 800, color: '#7c3aed', marginTop: 3 }}>
              🏠 {pedido.endereco_complemento}
            </div>
          )}
          {/* Observação da entrega ("portão azul", "Referência: loja da Yamaha",
              "ligar ao chegar"). Estava só no cupom impresso e no gestor — o
              motoqueiro no celular não via. */}
          {String(pedido.observacoes || '').trim() && (
            <div style={{
              fontSize: 13.5, fontWeight: 700, color: '#f59e0b', marginTop: 5,
              background: 'rgba(245,158,11,.12)', border: '1px solid #f59e0b',
              borderRadius: 8, padding: '6px 9px',
            }}>
              📝 {pedido.observacoes}
            </div>
          )}
        </div>
        <a href={mapsUrl(pedido, empresa)} target="_blank" rel="noopener noreferrer"
          title="Ver o ponto no mapa"
          style={{ flexShrink: 0, fontSize: 12, fontWeight: 700, color: '#7c3aed', textDecoration: 'none',
            background: 'rgba(124,58,237,.12)', border: '1px solid #7c3aed', borderRadius: 8, padding: '5px 10px', whiteSpace: 'nowrap' }}>
          🗺️ Rota
        </a>
      </div>

      {/* Aviso de endereço que o mapa não acha + botão pra tirar da rota. Uma
          parada não encontrada faz o Maps abrir SEM traçar nada — então é melhor
          o motoqueiro saber qual é e poder deixar essa de fora. */}
      {mine && (pedido.tipo_entrega || 'entrega') !== 'retirada' && (
        <div style={{ margin: '-4px 0 10px' }}>
          {(checagemEndereco === 'nao_achado' || checagemEndereco === 'longe') && (
            <div style={{ fontSize: 12.5, fontWeight: 700, color: '#b45309', background: 'rgba(245,158,11,.12)',
              border: '1px solid #f59e0b', borderRadius: 8, padding: '7px 10px', marginBottom: 6 }}>
              {checagemEndereco === 'longe'
                ? <>⚠️ Este endereço só foi encontrado <strong>muito longe da loja</strong> — deve ser
                    outra rua de nome parecido. Confirme o ponto com o cliente antes de sair.</>
                : <>⚠️ <strong>Endereço duvidoso</strong> — não encontramos no mapa. Se o Google
                    também não achar, ele derruba a rota das outras entregas: nesse caso tire da
                    rota e confirme com o cliente.</>}
            </div>
          )}
          {/* Cliente arrastou o ponto no mapa depois de fazer o pedido (mig 0183).
              O link de navegação já sai com o ponto novo — o aviso é pra quem já
              olhou a rota antes e memorizou o lugar errado. */}
          {pedido.endereco_pin_corrigido_em && (
            <div style={{ fontSize: 12.5, fontWeight: 700, color: '#047857', background: 'rgba(16,185,129,.12)',
              border: '1px solid #10b981', borderRadius: 8, padding: '7px 10px', marginBottom: 6 }}>
              📍 O cliente <strong>corrigiu o ponto no mapa</strong>. Abra a navegação de novo: o local mudou.
            </div>
          )}
          {checagemEndereco === undefined && pedido.endereco_lat == null && (
            <div style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 6 }}>
              ⏳ Conferindo o endereço no mapa...
            </div>
          )}
          {onAlternarRota && (
            <button type="button" onClick={() => onAlternarRota(pedido.id)}
              style={{ fontSize: 12, fontWeight: 700, cursor: 'pointer', padding: '5px 10px', borderRadius: 8,
                background: 'transparent', color: 'var(--text-muted)', border: '1px solid var(--border, #2a2a3a)' }}>
              {foraDaRota ? '↩️ Voltar pra rota' : '⛔ Tirar da rota'}
            </button>
          )}
        </div>
      )}


      {/* Itens do pedido — badge com a contagem; clica pra abrir e ver tudo (não esquecer nada) */}
      <button type="button" onClick={() => setVerItens(v => !v)}
        style={{
          display: 'inline-flex', alignItems: 'center', gap: 6, marginBottom: 10,
          background: 'rgba(124,58,237,.10)', border: '1px solid var(--border, #2a2a3a)',
          borderRadius: 8, padding: '5px 10px', cursor: 'pointer', color: 'var(--text)',
          fontSize: 12.5, fontWeight: 800,
        }}>
        🛍️ {totalItens} {totalItens === 1 ? 'item' : 'itens'}
        <span style={{ fontSize: 11, fontWeight: 600, opacity: .7 }}>{verItens ? '▲ fechar' : '▼ ver'}</span>
      </button>
      {verItens && (
        <ul style={{ listStyle: 'none', margin: '0 0 10px', padding: '8px 10px',
          background: 'rgba(0,0,0,.15)', border: '1px solid var(--border, #2a2a3a)', borderRadius: 8 }}>
          {itensPedido.map((it, i) => {
            // A montagem da quentinha (arroz, feijão, salada...) vem com preço 0 e
            // fica escondida — é coisa da cozinha, não do entregador. O que CUSTA
            // a mais é porção extra: isso o motoqueiro precisa ver, senão sai sem
            // levar. Ex: "1× Quentinha (M) + Churrasco extra".
            const { nome, complementos } = separarItem(it)
            const extras = complementos.filter(c => Number(c.preco ?? c.preco_adicional ?? 0) > 0)
            return (
              <li key={i} style={{ fontSize: 13.5, color: 'var(--text)', padding: '3px 0' }}>
                {bebidasIdx.has(i) && <span style={{ marginRight: 3 }}>🥤</span>}
                <strong>{it.quantidade ?? it.qtd ?? 1}×</strong> {nome || '—'}
                {extras.map((c, j) => (
                  <span key={j} style={{
                    display: 'inline-block', marginLeft: 6,
                    background: 'rgba(245,158,11,.18)', border: '1px solid #f59e0b',
                    color: '#f59e0b', borderRadius: 6, padding: '1px 7px',
                    fontSize: 12, fontWeight: 800, whiteSpace: 'nowrap',
                  }}>
                    + {Number(c.qtdTotal ?? 1) > 1 ? `${c.qtdTotal}× ` : ''}{c.nome}
                  </span>
                ))}
              </li>
            )
          })}
        </ul>
      )}
      {/* Pagamento: deixa MUITO claro se já pagou ou se o motoqueiro precisa cobrar */}
      <div style={{
        display: 'flex', justifyContent: 'space-between', alignItems: 'center',
        background: `${pg.cor}18`, border: `1.5px solid ${pg.cor}`,
        borderRadius: 10, padding: '10px 12px', marginBottom: 10,
      }}>
        <div>
          <div style={{ fontSize: 14, fontWeight: 900, color: pg.cor, letterSpacing: .3 }}>
            {pg.pago ? '✓ ' : '💵 '}{pg.titulo}
          </div>
          <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 1 }}>
            {pg.detalhe}
          </div>
          {/* Troco EM DESTAQUE — o motoqueiro precisa ver quanto levar de troco */}
          {ehDinheiro && trocoPara > 0 && (
            <div style={{ fontSize: 13.5, fontWeight: 900, color: pg.cor, marginTop: 4 }}>
              💰 Levar troco de {fmt(trocoLevar)}
              <span style={{ fontSize: 11.5, fontWeight: 700, opacity: .8 }}> · cliente paga com {fmt(trocoPara)}</span>
            </div>
          )}
          {ehDinheiro && trocoPara <= 0 && (
            <div style={{ fontSize: 11.5, fontWeight: 700, color: 'var(--text-muted)', marginTop: 3 }}>
              (troco não informado — confirme com o cliente)
            </div>
          )}
        </div>
        <strong style={{ fontSize: 18, color: 'var(--text)' }}>{fmt(pedido.total)}</strong>
      </div>

      {/* Alerta de bebida (menor que a caixa de pagamento) — fácil de esquecer */}
      {temBebida && (
        <div style={{
          display: 'flex', alignItems: 'center', gap: 6,
          background: 'rgba(245,158,11,.12)', border: '1px solid #f59e0b',
          borderRadius: 8, padding: '6px 10px', marginBottom: 10,
          fontSize: 12.5, fontWeight: 800, color: '#b45309',
        }}>
          🥤 Não esqueça: {bebidasNomes.join(', ')}
        </div>
      )}
      {/* O que o motoqueiro RECEBE nesta corrida (já com o desconto abatido) */}
      {/* Na loja que pede a taxa ao motoboy (Zebu) a taxa do pedido é do iFood/da loja, não dele:
          esconde este "Você recebe" pra não passar a ideia errada; o botão de taxa mostra o dele. */}
      {!exigeValor && pedido.taxa_entrega != null && Number(pedido.taxa_entrega) > 0 && (() => {
        const desc = descontoDoPedido(descontos, pedido)
        const liquido = Math.max(0, Number(pedido.taxa_entrega) - desc)
        return (
          <div style={{
            display: 'flex', justifyContent: 'space-between', alignItems: 'center',
            fontSize: 13.5, color: 'var(--text-muted)', margin: '0 2px 12px',
          }}>
            <span>🛵 Você recebe{desc > 0 ? <span style={{ fontSize: 11 }}> (taxa {fmt(pedido.taxa_entrega)} − {rotuloDoDesconto(pedido)} {fmt(desc)})</span> : ''}</span>
            <strong style={{ color: 'var(--text)', fontSize: 15 }}>{fmt(liquido)}</strong>
          </div>
        )
      })()}

      {/* Contato / rota — só faz sentido depois de aceitar */}
      {mine && (
        <>
          <div style={{ display: 'flex', gap: 8, marginBottom: isIfood && ifoodId ? 6 : 12 }}>
            {tel && <a href={telHref} style={btnLink('#0891b2')}>📞 {isIfood ? 'Ligar (iFood)' : 'Ligar'}</a>}
            {/* WhatsApp só pros pedidos que NÃO são do iFood (iFood não tem zap do cliente) */}
            {tel && !isIfood && <a href={`https://wa.me/${digitosWhatsapp(tel)}`} target="_blank" rel="noopener noreferrer" style={btnLink('#25d366')}>💬 Zap</a>}
          </div>
          {isIfood && ifoodId && (
            <div style={{
              display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8,
              background: 'rgba(234,29,44,.10)', border: '1.5px solid #ea1d2c',
              borderRadius: 10, padding: '8px 12px', marginBottom: 12, fontSize: 13, color: 'var(--text-muted)',
            }}>
              <span>Ao ligar, informe o ID do pedido:</span>
              <strong style={{ fontSize: 17, color: 'var(--text)', letterSpacing: 1 }}>{ifoodId}</strong>
            </div>
          )}
        </>
      )}

      {/* Taxa da entrega digitada pelo motoboy (só lojas que pedem — Zebu): um botão curto que abre o campo */}
      {mine && exigeValor && (
        editandoValor ? (
          <div style={{
            margin: '0 0 10px', padding: 10, borderRadius: 10,
            border: `1.5px solid ${erroValor ? '#ef4444' : '#7c3aed'}`, background: 'rgba(124,58,237,.08)',
          }}>
            <div style={{ display: 'flex', gap: 8 }}>
              <input
                autoFocus
                value={valorTxt}
                onChange={e => { setValorTxt(e.target.value.replace(/[^0-9,.]/g, '').slice(0, 7)); setErroValor(null) }}
                inputMode="decimal"
                placeholder="Taxa R$ 0,00"
                style={{
                  flex: 1, minWidth: 0, padding: '10px 8px', borderRadius: 10, textAlign: 'center',
                  fontSize: 18, fontWeight: 800, boxSizing: 'border-box',
                  border: '1.5px solid var(--border, #2a2a3a)', background: 'var(--bg, #0f0f1a)', color: 'var(--text)',
                }}
              />
              <button type="button" disabled={ocupado} onClick={() => run(salvarValor)}
                style={{ ...btnPrimario('#7c3aed'), width: 'auto', flexShrink: 0, padding: '0 18px' }}>
                {ocupado ? '...' : 'OK'}
              </button>
            </div>
            {erroValor && <div style={{ fontSize: 12.5, color: 'var(--danger, #ef4444)', marginTop: 6 }}>{erroValor}</div>}
          </div>
        ) : (
          <button type="button" onClick={abrirEditorValor}
            style={{
              width: '100%', margin: '0 0 10px', padding: '9px 0', borderRadius: 10, cursor: 'pointer',
              fontSize: 13.5, fontWeight: 800, color: '#7c3aed',
              background: valorMostrado != null ? 'rgba(124,58,237,.08)' : 'transparent',
              border: `1.5px ${valorMostrado != null ? 'solid' : 'dashed'} #7c3aed`,
            }}>
            {valorMostrado != null
              ? `🛵 Taxa ${fmt(valorMostrado)} · ${valorSalvo != null && origemValor === 'motoboy' ? 'editada' : 'calculada'} · editar`
              : '＋ Taxa de entrega'}
          </button>
        )
      )}

      {/* O QUE O CLIENTE PAGOU, SEMPRE A VISTA (25/10/2026)
          Pedido do dono: se o valor estiver errado o motoboy edita, mas ele
          precisa ver contra o que esta comparando. Sem esta linha, o #1177 do
          Mickey mostrava R$ 4,00 (tabela de km) numa entrega em que o cliente
          tinha pago R$ 5,00 — e sem a referencia ninguem percebe a diferenca. */}
      {exigeValor && mine && (pedido.tipo_entrega || 'entrega') !== 'retirada'
        && Number(pedido.taxa_entrega) > 0 && (
        <div style={{ textAlign: 'center', fontSize: 12, color: 'var(--text-muted)', margin: '-6px 0 10px' }}>
          Cliente pagou <strong style={{ color: 'var(--text)' }}>{fmt(pedido.taxa_entrega)}</strong> de entrega
          {valorMostrado != null && Math.abs(Number(valorMostrado) - Number(pedido.taxa_entrega)) >= 0.005 && (
            <span style={{ color: '#f59e0b', fontWeight: 700 }}> · não bate</span>
          )}
        </div>
      )}

      {/* Ação principal */}
      {!mine ? (
        onAceitar ? (
          <button type="button" onClick={() => run(() => onAceitar(pedido))} disabled={ocupado}
            style={btnPrimario('#0d9488')}>
            {ocupado ? 'Aceitando...' : '✋ Aceitar entrega'}
          </button>
        ) : (
          <div style={{ textAlign: 'center', fontSize: 12.5, color: 'var(--text-muted)', padding: '4px 0' }}>
            Aguarde sua vez para aceitar
          </div>
        )
      ) : !emRota ? (
        prontoParaSair ? (
          <button type="button" onClick={() => run(() => onSair(pedido))} disabled={ocupado}
            style={btnPrimario('#7c3aed')}>
            {ocupado ? 'Salvando...' : '🛵 Sair para entrega'}
          </button>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div style={{ textAlign: 'center', fontSize: 13, fontWeight: 700, color: '#d97706', background: 'rgba(217,119,6,.12)', border: '1px solid #d97706', borderRadius: 10, padding: '10px 0' }}>
              👨‍🍳 Aguardando a cozinha ficar pronto
            </div>
            {/* Se a comida já está pronta e a cozinha esqueceu de marcar, o motoboy sai
                mesmo assim — o pedido é dado como pronto e o nome de quem separou fica. */}
            <button type="button" onClick={() => run(() => onSair(pedido))} disabled={ocupado}
              style={{ ...btnPrimario('#7c3aed'), fontSize: 12.5, padding: '9px 0' }}>
              {ocupado ? 'Salvando...' : '🛵 Já está pronto — sair mesmo assim'}
            </button>
          </div>
        )
      ) : pedeCodigo ? (
        <div>
          <div style={{ display: 'flex', gap: 8 }}>
            <input
              value={codigo}
              onChange={e => { setCodigo(e.target.value.replace(/\D/g, '').slice(0, precisaCodigoIfood ? 8 : 4)); setErro(null) }}
              inputMode="numeric"
              placeholder={precisaCodigoIfood ? 'Cód. do cliente' : 'Código'}
              style={{
                flex: 1, minWidth: 0, width: '100%', padding: '10px 8px', borderRadius: 10, textAlign: 'center',
                fontSize: 18, fontWeight: 700, letterSpacing: 3,
                border: '1.5px solid var(--border, #2a2a3a)', background: 'var(--bg, #0f0f1a)', color: 'var(--text)',
              }}
            />
            <button type="button" onClick={confirmar} disabled={ocupado}
              style={{ ...btnPrimario('#16a34a'), width: 'auto', flexShrink: 0, padding: '0 16px', whiteSpace: 'nowrap' }}>
              {ocupado ? '...' : 'Entreguei'}
            </button>
          </div>
          {erro && <div style={{ fontSize: 12.5, color: 'var(--danger, #ef4444)', marginTop: 6 }}>{erro}</div>}
          <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 6 }}>
            {precisaCodigoIfood
              ? '📱 Peça ao cliente o código de confirmação do iFood (aparece no app dele).'
              : 'Peça ao cliente os 4 dígitos que aparecem na tela do pedido dele.'}
          </div>
        </div>
      ) : (
        <button type="button" onClick={() => run(async () => {
            if (!(await salvarValor())) return
            await onConfirmar(pedido)
          })} disabled={ocupado}
          style={btnPrimario('#16a34a')}>
          {ocupado ? 'Confirmando...' : '✓ Confirmar entrega'}
        </button>
      )}

      {/* Desistir: devolve a entrega pro pool (só nas minhas) */}
      {mine && onDesistir && (
        <button type="button" onClick={desistir} disabled={ocupado}
          style={{
            width: '100%', marginTop: 8, padding: '9px 0', borderRadius: 10,
            background: 'transparent', border: '1.5px solid var(--border, #2a2a3a)',
            color: 'var(--text-muted)', fontWeight: 700, fontSize: 13, cursor: 'pointer',
          }}>
          Largar entrega
        </button>
      )}
    </div>
  )
}

function btnLink(cor) {
  return {
    flex: 1, textAlign: 'center', textDecoration: 'none', padding: '9px 0', borderRadius: 10,
    border: `1.5px solid ${cor}`, color: cor, fontWeight: 700, fontSize: 13.5,
  }
}
function btnPrimario(cor) {
  return {
    width: '100%', padding: '12px 0', borderRadius: 10, border: 'none', cursor: 'pointer',
    background: cor, color: '#fff', fontWeight: 800, fontSize: 15,
  }
}
function filaBox(cor) {
  return {
    display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12,
    background: `${cor}18`, border: `1.5px solid ${cor}`, borderRadius: 12, padding: '12px 14px',
  }
}
function btnFila(cor) {
  return {
    flexShrink: 0, padding: '10px 16px', borderRadius: 10, border: 'none', cursor: 'pointer',
    background: cor, color: '#fff', fontWeight: 800, fontSize: 14, whiteSpace: 'nowrap',
  }
}

// ── Tela do entregador ──────────────────────────────────────
// Janela com a corrida completa: abre ao tocar num cartão do Histórico. Mostra o endereço, quanto o
// motoboy recebe (e de onde veio o valor), o pagamento, os itens e se já foi pago.
function DetalheCorrida({ pedido: p, descontos, empresa, onFechar }) {
  const ganho = ganhoDaCorrida(descontos, p)
  const desc = descontoDoPedido(descontos, p)
  const rotulo = rotuloValorEntregador(p)
  const itens = Array.isArray(p.itens) ? p.itens : []
  const linha = { display: 'flex', justifyContent: 'space-between', gap: 12, fontSize: 13.5, padding: '5px 0' }
  const titulo = { fontSize: 11.5, fontWeight: 800, letterSpacing: '.04em', color: 'var(--text-muted)', margin: '14px 0 4px' }
  const rua = [p.endereco_rua, p.endereco_numero].filter(Boolean).join(', ')
  const bairro = [p.endereco_bairro, p.endereco_cidade].filter(Boolean).join(', ')
  return (
    <div onClick={onFechar} style={{
      position: 'fixed', inset: 0, zIndex: 9999, background: 'rgba(0,0,0,.6)',
      display: 'flex', alignItems: 'flex-end', justifyContent: 'center',
    }}>
      <div onClick={e => e.stopPropagation()} style={{
        width: '100%', maxWidth: 560, maxHeight: '90dvh', overflowY: 'auto',
        background: 'var(--surface, #16161f)', color: 'var(--text)', borderRadius: '18px 18px 0 0',
        padding: '18px 18px calc(20px + env(safe-area-inset-bottom, 0px))',
      }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
          <div>
            <div style={{ fontSize: 18, fontWeight: 800 }}>
              {p.origem === 'ifood' && p.ifood_display_id
                ? <>iFood #{p.ifood_display_id} <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-muted)' }}>#{p.numero_pedido}</span></>
                : <>Pedido #{p.numero_pedido ?? p.id.slice(-4).toUpperCase()}</>}
            </div>
            <div style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>
              {new Date(p.created_at).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit' })}
            </div>
          </div>
          {p.entregador_pago
            ? <span style={{ fontSize: 12, fontWeight: 800, color: '#16a34a', background: 'rgba(34,197,94,.14)', padding: '4px 10px', borderRadius: 20 }}>✓ Pago</span>
            : <span style={{ fontSize: 12, fontWeight: 800, color: '#f59e0b', background: 'rgba(245,158,11,.14)', padding: '4px 10px', borderRadius: 20 }}>A receber</span>}
        </div>

        <div style={titulo}>CLIENTE</div>
        <div style={{ fontSize: 15, fontWeight: 700 }}>{p.cliente_nome || 'Cliente'}</div>

        <div style={titulo}>ENDEREÇO</div>
        <div style={{ fontSize: 14.5, fontWeight: 600 }}>{rua || '—'}</div>
        {bairro && <div style={{ fontSize: 13.5, color: 'var(--text-muted)' }}>{bairro}</div>}
        {p.endereco_complemento && <div style={{ fontSize: 13.5, fontWeight: 800, color: '#7c3aed', marginTop: 3 }}>🏠 {p.endereco_complemento}</div>}
        {String(p.observacoes || '').trim() && (
          <div style={{ fontSize: 13, fontWeight: 700, color: '#f59e0b', marginTop: 6 }}>📝 {p.observacoes}</div>
        )}
        <a href={mapsUrl(p, empresa)} target="_blank" rel="noopener noreferrer"
          style={{ display: 'inline-block', marginTop: 8, fontSize: 13, fontWeight: 800, color: '#7c3aed' }}>
          🗺️ Ver no mapa
        </a>

        <div style={titulo}>QUANTO VOCÊ RECEBE</div>
        <div style={{ ...linha, fontSize: 18, fontWeight: 800 }}>
          <span>Esta corrida</span><span style={{ color: '#16a34a' }}>{fmt(ganho)}</span>
        </div>
        {rotulo ? (
          <div style={{ fontSize: 12.5, color: rotulo.editado ? '#f59e0b' : 'var(--text-muted)', fontWeight: rotulo.editado ? 700 : 500 }}>
            {rotulo.texto}
          </div>
        ) : (
          <div style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>
            Taxa {fmt(p.taxa_entrega)}{desc > 0 ? ` − ${rotuloDoDesconto(p)} ${fmt(desc)}` : ''}
          </div>
        )}
        {p.entregador_pago && p.entregador_pago_em && (
          <div style={{ fontSize: 12.5, color: '#16a34a', marginTop: 4 }}>
            🧾 Pago em {new Date(p.entregador_pago_em).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}
          </div>
        )}

        <div style={titulo}>PAGAMENTO DO CLIENTE</div>
        <div style={linha}>
          <span>{p.forma_pagamento ? (ehDividido(p) ? textoPagamento(p) : p.forma_pagamento) : '—'}</span>
          <strong>{fmt(p.total)}</strong>
        </div>

        {itens.length > 0 && (
          <>
            <div style={titulo}>ITENS</div>
            {itens.map((it, i) => (
              <div key={i} style={linha}>
                <span>{it.quantidade ?? it.qtd ?? 1}× {it.nome}</span>
                {it.subtotal != null && <span style={{ color: 'var(--text-muted)' }}>{fmt(it.subtotal)}</span>}
              </div>
            ))}
          </>
        )}

        <button type="button" onClick={onFechar}
          style={{ ...btnPrimario('#7c3aed'), marginTop: 18 }}>Fechar</button>
      </div>
    </div>
  )
}

export default function PainelEntregador() {
  const { user, profile, empresa, logout } = useAuth()
  const [pedidos, setPedidos] = useState([])
  const [loading, setLoading] = useState(true)
  // Aba atual = o que está no link. Trocar de aba empurra no histórico, então
  // o "voltar" do celular anda entre as abas em vez de fechar a tela.
  const [searchParams, setSearchParams] = useSearchParams()
  const abaLink = searchParams.get('aba')
  const aba = ABAS.includes(abaLink) ? abaLink : 'disponiveis'
  const setAba = useCallback(id => {
    const p = new URLSearchParams(searchParams)
    p.set('aba', id)
    setSearchParams(p)
    try { localStorage.setItem(ABA_LEMBRADA, id) } catch { /* ignora */ }
  }, [searchParams, setSearchParams])

  // Reabrir pelo atalho na tela de início (PWA) entra em /entregas puro, sem o
  // ?aba=. Aí vale a última aba que ele estava usando.
  useEffect(() => {
    if (ABAS.includes(abaLink)) return
    let lembrada = null
    try { lembrada = localStorage.getItem(ABA_LEMBRADA) } catch { /* ignora */ }
    if (!ABAS.includes(lembrada) || lembrada === 'disponiveis') return
    const p = new URLSearchParams(searchParams)
    p.set('aba', lembrada)
    setSearchParams(p, { replace: true })
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  const [busca, setBusca] = useState('') // filtra por nº/código/cliente/endereço
  const [historico, setHistorico] = useState([])
  const [histLoading, setHistLoading] = useState(false)
  const [detalheHist, setDetalheHist] = useState(null) // corrida aberta (toque no cartão do histórico)
  const [taxaEditando, setTaxaEditando] = useState(null) // corrida do histórico com a taxa sendo editada
  const periodoHist = 'hoje' // o motoqueiro só vê o ganho do dia; zera todo dia
  const [, setTick] = useState(0) // atualiza "há X min" / atraso a cada 30s
  // Fila (E4): null = ainda não carregou. { fila_ativa, online, pausado, na_vez, posicao, total_fila }
  const [fila, setFila] = useState(null)
  const [filaBusy, setFilaBusy] = useState(false)

  // "Quem é você hoje?" — loja com cooperativa usa poucos logins e troca de
  // motoboy todo dia (Potiguar, 20/12/2026). O pedido sabe o LOGIN; aqui ele
  // passa a saber também a PESSOA. Só pergunta se a loja ligou
  // (empresas.motoboy_pergunta_nome). O nome fica salvo NESTE aparelho até o fim
  // do dia: outro celular, outro dia ou "Trocar" perguntam de novo.
  const perguntaNome = !!empresa?.motoboy_pergunta_nome
  const chaveNomeHoje = `fwc_motoboy_hoje_${user?.id || ''}`
  const hojeLocal = () => {
    const d = new Date()
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  }
  const lerNomeHoje = () => {
    try {
      const r = JSON.parse(localStorage.getItem(chaveNomeHoje) || 'null')
      return r && r.dia === hojeLocal() && r.nome ? String(r.nome) : ''
    } catch { return '' }
  }
  const [nomeHoje, setNomeHoje] = useState(lerNomeHoje)
  const [escolhendoNome, setEscolhendoNome] = useState(false)
  const [pessoas, setPessoas] = useState([])
  const [nomeDigitado, setNomeDigitado] = useState('')
  const [nomeErro, setNomeErro] = useState(null)
  const nomeRef = useRef('') // a versão mais nova do nome, pros handlers de pedido

  useEffect(() => { nomeRef.current = nomeHoje }, [nomeHoje])

  // Ao abrir (e quando o login/loja chegam), confere se já tem nome de hoje.
  useEffect(() => {
    if (!perguntaNome || !user?.id) return
    const n = lerNomeHoje()
    setNomeHoje(n)
    if (!n) setEscolhendoNome(true)
  }, [perguntaNome, user?.id]) // eslint-disable-line react-hooks/exhaustive-deps

  // Passou da meia-noite com o app aberto: vale o dia novo.
  useEffect(() => {
    if (!perguntaNome) return
    const t = setInterval(() => {
      if (!lerNomeHoje()) { setNomeHoje(''); setEscolhendoNome(true) }
    }, 60000)
    return () => clearInterval(t)
  }, [perguntaNome, user?.id]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!escolhendoNome || !empresa?.id) return
    supabase.from('entregadores_pessoas').select('id, nome')
      .eq('empresa_id', empresa.id).eq('ativo', true).order('nome')
      .then(({ data }) => setPessoas(data ?? []))
  }, [escolhendoNome, empresa?.id])

  async function escolherNome(nomeBruto) {
    // Arruma a caixa: "joao da silva" vira "Joao da Silva" (da/de/do/e ficam minúsculas).
    const nome = String(nomeBruto || '').replace(/\s+/g, ' ').trim()
      .toLowerCase().split(' ')
      .map((w, i) => (i > 0 && ['da', 'de', 'do', 'das', 'dos', 'e'].includes(w)) ? w : w.charAt(0).toUpperCase() + w.slice(1))
      .join(' ')
    if (nome.length < 2) { setNomeErro('Digite seu nome.'); return }
    setNomeErro(null)
    // Mesmo nome com letra maiúscula/minúscula diferente = a mesma pessoa.
    const jaTem = pessoas.find(p => p.nome.toLowerCase() === nome.toLowerCase())
    const final = jaTem ? jaTem.nome : nome
    if (!jaTem && empresa?.id) {
      // Se outro celular cadastrou na mesma hora, o índice único recusa: tudo bem.
      await supabase.from('entregadores_pessoas').insert({ empresa_id: empresa.id, nome: final })
    }
    try { localStorage.setItem(chaveNomeHoje, JSON.stringify({ nome: final, dia: hojeLocal() })) } catch { /* ignora */ }
    nomeRef.current = final
    setNomeHoje(final)
    setNomeDigitado('')
    setEscolhendoNome(false)
  }

  // GPS do motoqueiro — só pra usar como PARTIDA da rota. Pede uma vez ao abrir;
  // se ele negar, fica null e a rota parte da loja (ver origemRota).
  const [minhaPos, setMinhaPos] = useState(null)
  const posUlt = useRef(0)          // quando a última posição foi pro banco
  // 'prompt' = ainda vai perguntar · 'granted' = liberado · 'denied' = bloqueado
  // no navegador (aí não adianta pedir de novo, tem que ir nas configurações).
  const [permGps, setPermGps] = useState('prompt')
  const [ajudaGps, setAjudaGps] = useState(false)
  // GPS EM SEGUNDO PLANO — só no app FWC Gestor novo (com o plugin). No
  // navegador e no app antigo isto fica tudo desligado e vale o watchPosition.
  // Ver src/lib/appNativo.js e mig 0484.
  const rastreioNativo = useMemo(() => rastreioNativoDisponivel(), [])
  const [permNativa, setPermNativa] = useState(null)   // { location, backgroundLocation, notification }
  const [avisoRastreio, setAvisoRastreio] = useState(false) // aviso antes de pedir a permissão (regra da Play)
  const [ajudaBateria, setAjudaBateria] = useState(false)
  const rastreioLigado = useRef(false)
  const tokenRastreio = useRef(null)   // { token, em }
  const rastreioLimpo = useRef(false)  // já desligou um serviço que ficou da sessão anterior?
  const lerPermNativa = useCallback(async () => {
    if (!rastreioNativo) return
    const st = await permissoesRastreio()
    if (st) setPermNativa(st)
  }, [rastreioNativo])
  useEffect(() => {
    if (!rastreioNativo) return
    lerPermNativa()
    // Volta dos Ajustes do celular: relê se ele liberou o "permitir sempre".
    const aoVoltar = () => { if (document.visibilityState === 'visible') lerPermNativa() }
    document.addEventListener('visibilitychange', aoVoltar)
    return () => document.removeEventListener('visibilitychange', aoVoltar)
  }, [rastreioNativo, lerPermNativa])
  async function confirmarAvisoRastreio() {
    setAvisoRastreio(false)
    const st = await pedirPermissoesRastreio()
    if (st) setPermNativa(st)
    // Android 11+ às vezes não abre a caixinha do "sempre": manda pros Ajustes.
    if (st?.location === 'granted' && !temLocalizacaoSempre(st)) await abrirAjustesDoApp()
  }
  // O caminho pra liberar a localização é DIFERENTE em cada navegador, e mandar
  // o passo errado é pior que não mandar nada: o motoboy procura um cadeado que
  // não existe e desiste. (Zebu, 06/09/2026: o entregador estava no Safari e a
  // instrução era a do Chrome.)
  const navegador = (() => {
    const ua = typeof navigator !== 'undefined' ? navigator.userAgent : ''
    const iOS = /iPad|iPhone|iPod/.test(ua) || (/Macintosh/.test(ua) && typeof document !== 'undefined' && 'ontouchend' in document)
    const safari = /Safari/.test(ua) && !/Chrome|CriOS|Chromium|Edg|OPR/.test(ua)
    if (iOS && safari) return 'safari-ios'
    if (safari) return 'safari-mac'
    return 'chrome'
  })()

  useEffect(() => {
    if (!navigator.permissions?.query) return
    let vivo = true
    navigator.permissions.query({ name: 'geolocation' }).then(st => {
      if (!vivo) return
      setPermGps(st.state)
      st.onchange = () => setPermGps(st.state)
    }).catch(() => { /* navegador antigo: fica no 'prompt' */ })
    return () => { vivo = false }
  }, [])

  // Pedir a permissão PRECISA sair de um toque do motoboy: navegador só abre a
  // caixinha de "permitir localização" em cima de um gesto. Era isso que
  // faltava — quem negou uma vez não tinha como voltar atrás por dentro do app.
  function pedirGps() {
    if (!navigator.geolocation) { window.alert('Este aparelho não tem GPS disponível no navegador.'); return }
    navigator.geolocation.getCurrentPosition(
      pos => { setAjudaGps(false); setPermGps('granted'); setMinhaPos({ lat: pos.coords.latitude.toFixed(6), lng: pos.coords.longitude.toFixed(6) }); enviarPosicao(pos, true) },
      err => {
        setPermGps(err.code === 1 ? 'denied' : 'prompt')
        // Bloqueado: o navegador não abre mais a caixinha, então o jeito é
        // ensinar o caminho. Na tela, e não num alert() — no Safari o alert
        // ainda vem com o botão "Bloquear caixas de diálogo" do lado, e o
        // motoboy some com o aviso sem querer.
        if (err.code === 1) setAjudaGps(true)
      },
      { enableHighAccuracy: true, timeout: 15000 }
    )
  }
  // A LOJA VÊ ONDE ELE ESTÁ (mig 0245).
  //
  // Navegador não rastreia com a tela apagada — mas o motoqueiro abre o app a
  // cada confirmação de entrega, e é aí que o ponto anda. No painel da loja o
  // pino vem sempre com "atualizado há X min" do lado, pra ninguém confundir
  // ponto velho com motoboy parado.
  //
  // Uma linha por entregador, sem histórico: onde ele está agora resolve o
  // "cadê meu pedido"; por onde ele passou é vigília, não é operação.
  async function enviarPosicao(pos, forcar = false) {
    if (!empresa?.id || !user?.id) return
    // App novo rastreando pelo nativo: ele já grava (com velocidade, direção e
    // modo). Gravar daqui também seria escrita em dobro.
    if (rastreioLigado.current) return
    // No máximo uma gravação a cada 20s: o watchPosition dispara a cada passo
    // do GPS, e isso viraria centenas de escritas por corrida. O toque em
    // "Ativar" fura o freio — ali o motoboy está esperando ver o resultado.
    const agora = Date.now()
    if (!forcar && agora - posUlt.current < 20000) return
    posUlt.current = agora
    // Velocidade (m/s → km/h) e direção (graus, 0 = norte): o GPS manda vazio
    // ou NaN quando está parado ou não sabe — aí grava vazio (mig 0483).
    const num = v => (typeof v === 'number' && Number.isFinite(v) ? v : null)
    const vel = num(pos.coords.speed)
    const dir = num(pos.coords.heading)
    try {
      await supabase.from('entregador_posicoes').upsert({
        entregador_id: user.id,
        empresa_id:    empresa.id,
        lat:           Number(pos.coords.latitude.toFixed(6)),
        lng:           Number(pos.coords.longitude.toFixed(6)),
        precisao_m:    pos.coords.accuracy != null ? Math.round(pos.coords.accuracy) : null,
        velocidade_kmh: vel != null && vel >= 0 ? Math.min(999, Math.round(vel * 36) / 10) : null,
        direcao_graus:  dir != null && dir >= 0 ? Math.round(dir * 10) / 10 : null,
        modo:          null, // ponto do navegador/app aberto, não do rastreio em segundo plano
        atualizado_em: new Date().toISOString(),
      }, { onConflict: 'entregador_id' })
    } catch { /* posição é bônus: nada na entrega pode parar por causa dela */ }
  }

  // App novo: o watchPosition faria o Android abrir a caixinha de permissão
  // assim que a tela abre, ANTES do nosso aviso — a Play reprova (a divulgação
  // tem que vir antes do pedido). Lá ele só liga depois que a localização já
  // foi permitida pelo botão "Ativar".
  const gpsNativoLiberado = !rastreioNativo || permNativa?.location === 'granted'
  useEffect(() => {
    if (!navigator.geolocation || !gpsNativoLiberado) return
    const id = navigator.geolocation.watchPosition(
      pos => {
        // Safari não tem a API de Permissões pra localização, então o estado
        // 'granted' nunca chegaria por lá. Posição chegando É a permissão dada.
        setPermGps('granted'); setAjudaGps(false)
        setMinhaPos({ lat: pos.coords.latitude.toFixed(6), lng: pos.coords.longitude.toFixed(6) })
        enviarPosicao(pos)
      },
      () => setMinhaPos(null),
      { enableHighAccuracy: true, maximumAge: 60000, timeout: 15000 }
    )
    return () => navigator.geolocation.clearWatch(id)
  }, [empresa?.id, user?.id, gpsNativoLiberado]) // eslint-disable-line react-hooks/exhaustive-deps

  // Bebidas da loja (pra alertar o motoqueiro): carrega 1x os produtos das
  // categorias de bebida. Se não carregar (RLS), o fallback por palavra-chave cobre.
  const [bebidaIds, setBebidaIds] = useState(() => new Set())
  const [bebidaNomes, setBebidaNomes] = useState(() => new Set())
  const [bebidaPalavras, setBebidaPalavras] = useState(() => new Set())
  useEffect(() => {
    if (!empresa?.id) return
    let vivo = true
    ;(async () => {
      const { data } = await fetchAll(() => supabase.from('produtos').select('id, nome, categoria').eq('empresa_id', empresa.id).order('id'))
      if (!vivo || !data) return
      const ehBebida = c => /refriger|cerveja|suco|agua|energetic|bebida|drink/.test(normTxt(c))
      const ids = new Set(), nomes = new Set(), palavras = new Set()
      for (const p of data) if (ehBebida(p.categoria)) {
        ids.add(p.id); nomes.add(normTxt(p.nome))
        for (const w of palavrasDeMarca(p.nome)) palavras.add(w)
      }
      setBebidaIds(ids); setBebidaNomes(nomes); setBebidaPalavras(palavras)
    })()
    return () => { vivo = false }
  }, [empresa?.id])

  // Quais itens do pedido são bebida — devolve o índice (pra marcar na lista) e
  // o nome (pra escrever no alerta).
  //
  // O iFood manda o item SEM produto_id e com o nome do cardápio DELE. No
  // pedido 43 do Zebu (03/09/2026) veio "Pepsi 200ml": não bateu no id, não
  // bateu no nome exato (na loja é "Pepsi Cola 1l", "Refrigerante Pepsi 350ml")
  // e "pepsi" não estava na lista fixa — o motoqueiro saiu sem a bebida. Agora
  // basta UMA palavra de marca da loja aparecer no nome do item.
  function bebidasDoPedido(pedido) {
    const itens = Array.isArray(pedido.itens) ? pedido.itens : []
    const ehBebidaTxt = txt => {
      const n = normTxt(txt)
      if (!n) return false
      return bebidaNomes.has(n) || BEBIDA_KEYWORDS.test(n) || palavrasDeMarca(txt).some(p => bebidaPalavras.has(p))
    }
    const idx = new Set(), nomes = []
    itens.forEach((it, i) => {
      const qtd = Number(it?.quantidade ?? it?.qtd ?? 1) || 1
      const { nome, complementos } = separarItem(it)
      if ((it?.produto_id && bebidaIds.has(it.produto_id)) || ehBebidaTxt(it?.nome)) {
        idx.add(i)
        nomes.push(qtd + '× ' + (nome || it?.nome || 'bebida'))
        return
      }
      // Bebida que vem dentro do combo ("Prato + Refrigerante lata").
      const dentro = complementos.filter(c => ehBebidaTxt(c?.nome))
      if (dentro.length) {
        idx.add(i)
        for (const c of dentro) nomes.push((Number(c.qtdTotal ?? qtd) || qtd) + '× ' + c.nome)
      }
    })
    return { idx, nomes }
  }

  // Config global: exigir código de entrega da loja? (iFood sempre exige o dele.)
  const [exigeCodigo, setExigeCodigo] = useState(true)
  useEffect(() => {
    let vivo = true
    exigeCodigoEntrega().then(v => { if (vivo) setExigeCodigo(v) })
    return () => { vivo = false }
  }, [])

  // A RLS já limita: cada entregador recebe os pedidos dele + os 'pronto' livres
  // da própria loja. Por isso basta filtrar por status e deixar o banco filtrar o resto.
  const carregar = useCallback(async () => {
    if (!user) return
    const { data, error } = await supabase
      .from('pedidos_delivery')
      .select('*')
      .in('status', ['confirmado', 'em_preparo', 'pronto', 'saiu_entrega'])
      .order('created_at')
    // Sinal ruim na rua: falhou a leitura, fica a lista que já estava (não some tudo).
    if (error) { setLoading(false); return }
    setPedidos(data ?? [])
    setLoading(false)
  }, [user])

  useEffect(() => {
    const id = setInterval(() => setTick(t => t + 1), 30000)
    return () => clearInterval(id)
  }, [])

  useEffect(() => {
    carregar()
    if (!user) return
    // Sem filtro de coluna: o Realtime respeita a RLS, então só chegam eventos
    // dos pedidos que este entregador pode ver (os dele + o pool da loja).
    const canal = supabase
      .channel(`entregas_${user.id}`)
      .on('postgres_changes',
        { event: '*', schema: 'public', table: 'pedidos_delivery' },
        () => carregar())
      .subscribe()
    return () => { canal.unsubscribe() }
  }, [user, carregar])

  // Reserva do Realtime. No celular, com a tela bloqueada ou o app em segundo
  // plano, o sistema derruba a conexão ao vivo — e ela não volta sozinha. O
  // motoqueiro abria o app e a lista estava congelada na hora em que ele saiu:
  // na CDBom (14/09/2026) o Jonathan saiu às 15:45 com 4 pedidos e os que
  // chegaram depois (#1111, #1112, #1114) nunca apareceram pra ele; a loja
  // despachou sem entregador. Agora a lista também atualiza sozinha a cada
  // 20 s e na hora em que o app volta pra frente.
  useEffect(() => {
    if (!user) return
    const id = setInterval(() => { if (document.visibilityState === 'visible') carregar() }, 20000)
    const aoVoltar = () => { if (document.visibilityState === 'visible') carregar() }
    document.addEventListener('visibilitychange', aoVoltar)
    window.addEventListener('focus', aoVoltar)
    window.addEventListener('online', aoVoltar)
    return () => {
      clearInterval(id)
      document.removeEventListener('visibilitychange', aoVoltar)
      window.removeEventListener('focus', aoVoltar)
      window.removeEventListener('online', aoVoltar)
    }
  }, [user, carregar])

  // Estado da fila (E4). Faz polling curto porque a fila muda no profile de
  // OUTROS entregadores (que o Realtime deste usuário não recebe).
  const carregarFila = useCallback(async () => {
    if (!user) return
    const { data } = await supabase.rpc('entregador_estado')
    if (data) setFila(data)
  }, [user])

  useEffect(() => {
    carregarFila()
    const t = setInterval(carregarFila, 5000)
    return () => clearInterval(t)
  }, [carregarFila])

  async function acaoFila(rpc, args) {
    setFilaBusy(true)
    await supabase.rpc(rpc, args)
    await Promise.all([carregarFila(), carregar()])
    setFilaBusy(false)
  }
  const ficarOnline    = () => acaoFila('entregador_set_online', { p_online: true })
  const ficarOffline   = () => acaoFila('entregador_set_online', { p_online: false })
  const finalizarVez   = () => acaoFila('entregador_finalizar_vez')
  const voltarFila      = () => acaoFila('entregador_voltar_fila')

  async function notificarCliente(pedidoId, novoStatus) {
    try {
      const { data: { session } } = await supabase.auth.getSession()
      fetch(`${SUPABASE_URL}/functions/v1/whatsapp-pedido-notify`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${session?.access_token ?? SUPABASE_ANON_KEY}`,
        },
        body: JSON.stringify({ pedido_id: pedidoId, novo_status: novoStatus }),
      })
    } catch { /* best-effort */ }
  }

  async function aceitar(pedido) {
    // Com fila ativa, o servidor decide se posso aceitar (tenho que estar na vez).
    if (fila?.fila_ativa) {
      const { data: ok } = await supabase.rpc('entregador_aceitar_pedido', { p_pedido: pedido.id })
      await Promise.all([carregar(), carregarFila()])
      if (ok === false) { alert('Não deu pra aceitar — ou não é a sua vez, ou outro motoqueiro pegou primeiro.'); return }
      // Fica na aba "Disponíveis" pra poder aceitar vários pedidos antes de dar saída.
      return
    }
    // Pool livre (comportamento padrão): otimista, o reload corrige se outro pegou.
    const pessoa = perguntaNome && nomeRef.current ? { entregador_pessoa: nomeRef.current } : {}
    setPedidos(prev => prev.map(p => p.id === pedido.id ? { ...p, entregador_id: user.id, ...pessoa } : p))
    const { data } = await supabase.from('pedidos_delivery')
      .update({ entregador_id: user.id, ...pessoa }).eq('id', pedido.id).is('entregador_id', null).select('id')
    await carregar()
    // Fica na aba "Disponíveis" pra aceitar vários; só avisa se não conseguiu pegar.
    if (!data || !data.length) alert('Não deu pra aceitar — outro motoqueiro pode ter pego primeiro. Atualize a lista.')
  }

  async function sairParaEntrega(pedido) {
    const update = { status: 'saiu_entrega', saiu_entrega_at: new Date().toISOString() }
    // Quem sai com o pedido é quem leva: vale o nome de agora, mesmo que outra
    // pessoa tenha aceitado antes no mesmo login.
    if (perguntaNome && nomeRef.current) update.entregador_pessoa = nomeRef.current
    if (exigeCodigo && !pedido.codigo_entrega) update.codigo_entrega = novoCodigoEntrega(true)
    // Se ninguém deu o "Pronto" ainda, a SAÍDA do motoboy registra o pronto
    // (ele já está com o pedido na bag e vai sair = está pronto). Fica no nome dele.
    if (!pedido.pronto_por) {
      update.pronto_por = user.id
      update.pronto_nome = profile?.nome || 'Motoboy'
    }
    setPedidos(prev => prev.map(p => p.id === pedido.id ? { ...p, ...update } : p))
    await supabase.from('pedidos_delivery').update(update).eq('id', pedido.id)
    notificarCliente(pedido.id, 'saiu_entrega')
  }

  async function confirmarEntrega(pedido) {
    setPedidos(prev => prev.filter(p => p.id !== pedido.id))
    // Pedido que não passou por "sair" (iFood, entrega direta) ainda fica com o nome.
    const pessoa = perguntaNome && nomeRef.current && !pedido.entregador_pessoa ? { entregador_pessoa: nomeRef.current } : {}
    await supabase.from('pedidos_delivery').update({ status: 'entregue', ...pessoa }).eq('id', pedido.id)
    notificarCliente(pedido.id, 'entregue')
  }

  // Dá saída em TODOS os pedidos aceitos que ainda não saíram (de uma vez).
  async function sairComTodas(lista) {
    const aSair = (lista || []).filter(p => p.status === 'confirmado' || p.status === 'em_preparo' || p.status === 'pronto')
    if (!aSair.length) return
    if (!window.confirm(`Dar saída em ${aSair.length} pedido(s) de uma vez?`)) return
    for (const p of aSair) await sairParaEntrega(p)
  }

  // Força pegar a versão mais nova do app (limpa cache + atualiza o service
  // worker) — pro motoqueiro não ficar preso numa versão antiga no navegador.
  const [atualizando, setAtualizando] = useState(false)
  async function atualizarApp() {
    setAtualizando(true)
    try {
      if ('serviceWorker' in navigator) {
        const regs = await navigator.serviceWorker.getRegistrations()
        await Promise.all(regs.map(r => r.update()))
      }
      if ('caches' in window) {
        const keys = await caches.keys()
        await Promise.all(keys.map(k => caches.delete(k)))
      }
    } catch { /* segue pro reload de qualquer jeito */ }
    window.location.reload()
  }

  // iFood com código de entrega (F1): valida o código do cliente no iFood.
  // Retorna true se o iFood aceitou (pedido concluído) — o card mostra o erro se não.
  async function confirmarEntregaIfood(pedido, codigo) {
    try {
      const { data: { session } } = await supabase.auth.getSession()
      const res = await fetch(`${SUPABASE_URL}/functions/v1/ifood-integration`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${session?.access_token ?? SUPABASE_ANON_KEY}`,
        },
        body: JSON.stringify({ acao: 'verify_delivery_code', pedido_id: pedido.id, codigo }),
      })
      const json = await res.json()
      if (json?.valid) {
        setPedidos(prev => prev.filter(p => p.id !== pedido.id))
        return true
      }
      return false
    } catch {
      return false
    }
  }

  // Desistir: devolve o pedido pro pool. Se já tinha saído pra entrega, volta
  // pra 'pronto' pra outro motoqueiro pegar (a RLS 0079 permite esse caso).
  async function desistirEntrega(pedido) {
    const update = { entregador_id: null }
    if (pedido.status === 'saiu_entrega') update.status = 'pronto'
    setPedidos(prev => prev.map(p => p.id === pedido.id ? { ...p, ...update } : p))
    await supabase.from('pedidos_delivery').update(update).eq('id', pedido.id).eq('entregador_id', user.id)
    carregar()
  }

  // Histórico: entregas já concluídas por este entregador (carrega ao abrir a aba)
  useEffect(() => {
    if (aba !== 'historico' || !user) return
    setHistLoading(true)
    supabase
      .from('pedidos_delivery')
      .select('id, numero_pedido, cliente_nome, total, taxa_entrega, valor_entregador, valor_entregador_origem, valor_entregador_calculado, forma_pagamento, pagamentos, origem, subtotal, itens, observacoes, ifood_display_id, endereco_complemento, endereco_rua, endereco_numero, endereco_bairro, endereco_cidade, created_at, entregador_pago, entregador_pago_em, pix_status, mp_payment_status')
      .eq('entregador_id', user.id)
      .eq('status', 'entregue')
      .order('created_at', { ascending: false })
      .limit(100)
      .then(({ data }) => { setHistorico(data ?? []); setHistLoading(false) })
  }, [aba, user])

  const minhas = pedidos.filter(p => p.entregador_id === user?.id)
  const idsMinhas = minhas.map(p => p.id).join(',')

  // Paradas que o motoqueiro tirou da rota na mão. Fica só no aparelho dele
  // (não é decisão da loja) e sobrevive a fechar o app — se sumisse no refresh
  // ele teria que tirar de novo a cada vez.
  const chaveFora = `fwc_fora_rota_${user?.id || ''}`
  const [foraDaRota, setForaDaRota] = useState(() => {
    try { return new Set(JSON.parse(localStorage.getItem(chaveFora) || '[]')) } catch { return new Set() }
  })
  const alternarForaDaRota = useCallback((id) => {
    setForaDaRota(atual => {
      const novo = new Set(atual)
      if (novo.has(id)) novo.delete(id); else novo.add(id)
      try { localStorage.setItem(chaveFora, JSON.stringify([...novo])) } catch { /* ignore */ }
      return novo
    })
  }, [chaveFora])
  // Limpa ids de entregas que já saíram da lista, senão o localStorage cresce pra
  // sempre e um pedido futuro poderia nascer "fora da rota" por reuso de id.
  useEffect(() => {
    const vivos = new Set(minhas.map(p => p.id))
    setForaDaRota(atual => {
      const limpo = new Set([...atual].filter(id => vivos.has(id)))
      if (limpo.size === atual.size) return atual
      try { localStorage.setItem(chaveFora, JSON.stringify([...limpo])) } catch { /* ignore */ }
      return limpo
    })
  }, [idsMinhas, chaveFora]) // eslint-disable-line react-hooks/exhaustive-deps

  // Entregas que realmente entram na rota: fora as de retirada e as que o
  // motoqueiro tirou na mão.
  const naRota = minhas.filter(p => entraNaRota(p) && !foraDaRota.has(p.id))

  // Confere no mapa os endereços SEM coordenada salva (pedido antigo). Um que o
  // mapa não acha derruba a rota inteira — melhor o motoqueiro saber qual é.
  // Uma consulta por vez, com pausa: o serviço é gratuito e limita rajadas.
  const [checagem, setChecagem] = useState(() => new Map())
  useEffect(() => {
    if (aba !== 'minhas') return
    const pendentes = minhas.filter(p => entraNaRota(p) && p.endereco_lat == null && !checagem.has(p.id))
    if (pendentes.length === 0) return
    const ctrl = new AbortController()
    let cancelado = false
    ;(async () => {
      for (const p of pendentes) {
        if (cancelado) return
        const r = await conferirEndereco(p, empresa, ctrl.signal)
        if (cancelado) return
        setChecagem(m => new Map(m).set(p.id, r))
        await new Promise(res => setTimeout(res, 1200)) // respeita o limite do serviço
      }
    })()
    return () => { cancelado = true; ctrl.abort() }
  }, [idsMinhas, aba, empresa?.estado]) // eslint-disable-line react-hooks/exhaustive-deps

  // Posição de cada entrega na rota calculada (id → 1, 2, 3...), pro motoqueiro
  // ver no card a MESMA sequência que o Maps vai abrir. Sem isso a rota sai
  // otimizada mas os cards seguem em ordem de chegada e ele se perde.
  const idsNaRota = naRota.map(p => p.id).join(',')
  const ordemRota = useMemo(() => {
    const seq = pedidosOrdenados(naRota, minhaPos, empresa)
    return new Map(seq.map((p, i) => [p.id, i + 1]))
    // Depende dos IDs (não do array): o realtime recria a lista a cada evento e
    // recalcular a rota toda vez faria a ordem piscar na tela do motoqueiro.
  }, [idsNaRota, minhaPos?.lat, minhaPos?.lng, empresa?.latitude, empresa?.longitude]) // eslint-disable-line react-hooks/exhaustive-deps
  // Disponíveis pro motoboy: só ENTREGA (retirada o cliente busca), sem dono e que
  // ainda NÃO saiu. Pedido em 'saiu_entrega' já foi despachado (no iFood ou aqui) —
  // não faz sentido aparecer como "aceitar". Ele só aparece pra alguém se o gestor
  // atribuir um motoqueiro (aí cai nas "Aceitas" dele).
  const disponiveis = pedidos.filter(p =>
    p.tipo_entrega !== 'retirada' && !p.entregador_id &&
    ['confirmado', 'em_preparo', 'pronto'].includes(p.status)
  )

  // Busca (loja com muito pedido): filtra por nº do pedido, código de entrega,
  // nº do iFood, nome do cliente ou endereço.
  const buscaLimpa = busca.trim().toLowerCase()
  const filtraBusca = (lista) => {
    if (!buscaLimpa) return lista
    return lista.filter(p => [
      p.numero_pedido, p.ifood_display_id, p.codigo_entrega,
      p.cliente_nome, enderecoTexto(p), String(p.id || '').slice(-4),
    ].filter(Boolean).join(' ').toLowerCase().includes(buscaLimpa))
  }
  const disponiveisF = filtraBusca(disponiveis)
  const minhasF = filtraBusca(minhas)

  // Desconto por corrida deste motoqueiro — abatido do que ele recebe. São dois:
  // um pras corridas do iFood, outro pras da loja (cada loja usa o que quiser).
  const descontosEntrega = descontosDoEntregador(profile)

  // Fila (E4): com a fila ativa, só quem está online, sem pausa e na vez aceita.
  const filaAtiva = !!fila?.fila_ativa
  const emAtividade = !filaAtiva || (fila?.online && !fila?.pausado) // pode ver o pool?
  const podeAceitar = !filaAtiva || !!fila?.na_vez

  // QUANDO O GPS EM SEGUNDO PLANO LIGA (só no app novo):
  //   com entrega aceita ou em rota → 'entrega' (1 ponto a cada 20 s)
  //   online na fila, sem pausa e sem entrega → 'disponivel' (1 por minuto)
  //   fora disso → desligado, pra não gastar bateria nem vigiar ninguém à toa.
  // No passo 2 (corridas estilo Uber) a aba de corridas só mexe nesta regra.
  const modoRastreio = !rastreioNativo ? null
    : minhas.length > 0 ? 'entrega'
    : (filaAtiva && fila?.online && !fila?.pausado) ? 'disponivel'
    : null
  useEffect(() => {
    if (!rastreioNativo || !user?.id || !empresa?.id) return
    let vivo = true
    ;(async () => {
      if (!modoRastreio || permNativa?.location !== 'granted') {
        // Desliga — e, na 1ª vez, desliga também o serviço que pode ter ficado
        // rodando de antes (Android reinicia o serviço sozinho com o app fechado).
        if (rastreioLigado.current || tokenRastreio.current || !rastreioLimpo.current) {
          rastreioLimpo.current = true
          rastreioLigado.current = false
          tokenRastreio.current = null
          await pararRastreio()
          await supabase.rpc('rastreio_parar')
        }
        return
      }
      rastreioLimpo.current = true
      // A chave vale 14 h no servidor; renova com folga num turno comprido.
      if (!tokenRastreio.current || Date.now() - tokenRastreio.current.em > 12 * 3600e3) {
        const { data, error } = await supabase.rpc('rastreio_iniciar')
        if (!vivo || error || !data) return
        tokenRastreio.current = { token: data, em: Date.now() }
      }
      rastreioLigado.current = await iniciarRastreio({
        modo: modoRastreio,
        token: tokenRastreio.current.token,
        aoPosicao: p => {
          setPermGps('granted')
          setMinhaPos({ lat: p.lat.toFixed(6), lng: p.lng.toFixed(6) })
        },
      })
    })()
    return () => { vivo = false }
  }, [rastreioNativo, modoRastreio, permNativa?.location, user?.id, empresa?.id])

  // Sair do login desliga o GPS e mata a chave na hora.
  async function sairDoApp() {
    if (rastreioNativo) {
      rastreioLigado.current = false
      tokenRastreio.current = null
      await pararRastreio()
      await supabase.rpc('rastreio_parar')
    }
    logout()
  }

  return (
    <div style={{ minHeight: '100vh', background: 'var(--bg, #0f0f1a)' }}>
      {/* Quem é você hoje? Tela cheia: sem nome de hoje não dá pra seguir. Se ele
          abriu por "Trocar motoboy" (já tem nome), pode voltar sem trocar. */}
      {perguntaNome && escolhendoNome && (
        <div style={{
          position: 'fixed', inset: 0, zIndex: 100, background: 'var(--bg, #0f0f1a)',
          overflowY: 'auto', padding: '28px 18px',
        }}>
          <div style={{ maxWidth: 420, margin: '0 auto' }}>
            <div style={{ fontSize: 22, fontWeight: 900, color: 'var(--text)', marginBottom: 4 }}>Quem é você hoje?</div>
            <div style={{ fontSize: 13.5, color: 'var(--text-muted)', marginBottom: 16, lineHeight: 1.5 }}>
              Toque no seu nome. Assim a loja sabe quem fez cada entrega.
            </div>
            {pessoas.length > 0 && (
              <div style={{ display: 'grid', gap: 8, marginBottom: 18 }}>
                {pessoas.map(p => (
                  <button key={p.id} type="button" onClick={() => escolherNome(p.nome)}
                    style={{
                      textAlign: 'left', padding: '14px 16px', borderRadius: 12, cursor: 'pointer',
                      border: `2px solid ${p.nome === nomeHoje ? '#7c3aed' : 'var(--border, #2a2a3a)'}`,
                      background: 'var(--surface, #16161f)', color: 'var(--text)', fontSize: 16, fontWeight: 700,
                    }}>
                    🛵 {p.nome}
                  </button>
                ))}
              </div>
            )}
            <div style={{ fontSize: 13, fontWeight: 800, color: 'var(--text)', marginBottom: 6 }}>
              {pessoas.length ? 'Meu nome não está na lista' : 'Digite seu nome'}
            </div>
            <input
              value={nomeDigitado}
              onChange={e => setNomeDigitado(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter') escolherNome(nomeDigitado) }}
              placeholder="Nome e sobrenome"
              maxLength={60}
              style={{
                width: '100%', boxSizing: 'border-box', padding: '13px 14px', borderRadius: 12, fontSize: 16,
                border: '1px solid var(--border, #2a2a3a)', background: 'var(--surface, #16161f)', color: 'var(--text)',
              }}
            />
            {nomeErro && <div style={{ color: '#ef4444', fontSize: 13, marginTop: 6 }}>{nomeErro}</div>}
            <button type="button" onClick={() => escolherNome(nomeDigitado)}
              style={{ width: '100%', marginTop: 10, padding: '14px', borderRadius: 12, border: 'none', cursor: 'pointer', background: '#7c3aed', color: '#fff', fontSize: 16, fontWeight: 800 }}>
              Entrar
            </button>
            {nomeHoje && (
              <button type="button" onClick={() => setEscolhendoNome(false)}
                style={{ width: '100%', marginTop: 8, padding: '12px', borderRadius: 12, cursor: 'pointer', background: 'none', border: '1px solid var(--border, #2a2a3a)', color: 'var(--text)', fontSize: 14 }}>
                Continuar como {nomeHoje}
              </button>
            )}
          </div>
        </div>
      )}
      <header style={{
        position: 'sticky', top: 0, zIndex: 10,
        display: 'flex', alignItems: 'center', justifyContent: 'space-between',
        padding: '12px 16px', background: 'var(--surface, #16161f)',
        borderBottom: '1px solid var(--border, #2a2a3a)',
      }}>
        <div>
          <div style={{ fontWeight: 800, fontSize: 16, color: 'var(--text)' }}>Minhas entregas</div>
          <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
            {empresa?.nome || ''} · {profile?.nome || user?.email}
          </div>
          {perguntaNome && nomeHoje && (
            <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--text)', marginTop: 2 }}>
              🛵 Hoje: {nomeHoje}{' '}
              <button type="button" onClick={() => { setNomeErro(null); setEscolhendoNome(true) }}
                style={{ background: 'none', border: 'none', color: '#7c3aed', fontWeight: 800, fontSize: 12, cursor: 'pointer', padding: '0 4px', textDecoration: 'underline' }}>
                Trocar motoboy
              </button>
            </div>
          )}
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <button type="button" onClick={atualizarApp} disabled={atualizando}
            style={{ background: 'none', border: '1px solid var(--border, #2a2a3a)', color: 'var(--text)', borderRadius: 8, padding: '6px 12px', cursor: 'pointer', fontSize: 13 }}>
            {atualizando ? '...' : '🔄 Atualizar'}
          </button>
          <button type="button" onClick={sairDoApp}
            style={{ background: 'none', border: '1px solid var(--border, #2a2a3a)', color: 'var(--text)', borderRadius: 8, padding: '6px 12px', cursor: 'pointer', fontSize: 13 }}>
            Sair
          </button>
        </div>
      </header>

      {/* Localização: o motoboy precisa ver se está ligada e conseguir ligar
          por aqui. Antes o navegador perguntava uma vez e pronto — quem
          negasse ficava invisível pra loja pra sempre, sem saber. */}
      <div style={{ maxWidth: 560, margin: '0 auto', padding: '14px 16px 0' }}>
        {/* App FWC Gestor novo: GPS em segundo plano. */}
        {rastreioNativo && (() => {
          const ligada = permNativa?.location === 'granted'
          const sempre = temLocalizacaoSempre(permNativa)
          const cor = !ligada ? '#f59e0b' : sempre ? '#16a34a' : '#2563eb'
          return (
            <div style={{ border: `1px solid ${cor}`, background: `${cor}14`, borderRadius: 10, padding: '10px 12px' }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontWeight: 800, fontSize: 13.5, color: 'var(--text)' }}>
                    {!ligada ? '📍 Localização desligada' : sempre ? '📍 Localização ligada' : '📍 Localização só com o app aberto'}
                  </div>
                  <div style={{ fontSize: 12, color: 'var(--text-muted)', lineHeight: 1.45 }}>
                    {!ligada
                      ? 'O app usa sua localização para a loja acompanhar suas entregas, mesmo com o app fechado. Toque em Ativar para ver os detalhes.'
                      : !modoRastreio
                        ? 'Liga sozinha quando você fica online ou pega uma entrega.'
                        : sempre
                          ? 'A loja vê onde você está, mesmo com a tela apagada.'
                          : 'Com a tela apagada a loja perde você. Toque em Permitir sempre.'}
                  </div>
                </div>
                {(!ligada || !sempre) && (
                  <button type="button" onClick={() => setAvisoRastreio(true)}
                    style={{ flexShrink: 0, background: cor, border: 'none', color: '#fff', borderRadius: 8, padding: '9px 14px', cursor: 'pointer', fontSize: 13, fontWeight: 800 }}>
                    {!ligada ? 'Ativar' : 'Permitir sempre'}
                  </button>
                )}
              </div>
              {ligada && (
                <button type="button" onClick={() => setAjudaBateria(v => !v)}
                  style={{ marginTop: 6, background: 'none', border: 'none', padding: 0, color: '#7c3aed', fontSize: 12, fontWeight: 700, cursor: 'pointer', textDecoration: 'underline' }}>
                  O celular fecha o app sozinho?
                </button>
              )}
              {ajudaBateria && (
                <div style={{ marginTop: 6, fontSize: 12.5, color: 'var(--text)', lineHeight: 1.6 }}>
                  Alguns celulares (Xiaomi, Samsung, Motorola) desligam o app pra economizar bateria. Para não sumir do mapa:
                  <ol style={{ margin: '4px 0 6px', paddingLeft: 18 }}>
                    <li>Toque em <strong>Abrir ajustes</strong> abaixo.</li>
                    <li>Entre em <strong>Bateria</strong> (ou “Economia de bateria”).</li>
                    <li>Escolha <strong>Sem restrições</strong> (ou “Não otimizar”).</li>
                    <li>No Xiaomi, ligue também <strong>Início automático</strong>.</li>
                  </ol>
                  <button type="button" onClick={abrirAjustesDoApp}
                    style={{ background: '#7c3aed', border: 'none', color: '#fff', borderRadius: 8, padding: '7px 12px', cursor: 'pointer', fontSize: 12.5, fontWeight: 800 }}>
                    Abrir ajustes
                  </button>
                </div>
              )}
            </div>
          )
        })()}

        {/* Aviso ANTES do pedido de permissão (divulgação em destaque da Play).
            A 1ª versão foi recusada em 29/12: o cartão herdava o fundo escuro do
            tema com letra escura (ilegível) e o texto não seguia o modelo da Play.
            Agora: cores fixas (sempre legível), a frase no formato que a Play pede
            — o que coleta, para quê, e "mesmo com o app fechado ou sem uso" — e
            dois botões claros (Recusar / Aceitar). */}
        {avisoRastreio && (
          <div role="dialog" aria-modal="true" aria-labelledby="aviso-loc-titulo"
            style={{ position: 'fixed', inset: 0, zIndex: 1000, background: 'rgba(0,0,0,.65)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16 }}>
            <div style={{ background: '#ffffff', color: '#111827', borderRadius: 16, padding: 22, maxWidth: 440, width: '100%', lineHeight: 1.55, boxShadow: '0 10px 40px rgba(0,0,0,.35)' }}>
              <div style={{ fontSize: 40, textAlign: 'center', lineHeight: 1 }}>📍</div>
              <h2 id="aviso-loc-titulo" style={{ fontWeight: 900, fontSize: 20, margin: '8px 0 12px', textAlign: 'center', color: '#111827' }}>
                Uso da sua localização
              </h2>
              <p style={{ margin: '0 0 12px', fontSize: 15.5, color: '#111827' }}>
                O <strong>FWC Gestor</strong> coleta dados da sua <strong>localização</strong> para mostrar à loja onde
                você está durante as entregas, <strong>mesmo quando o app está fechado ou não está em uso</strong>.
              </p>
              <ul style={{ margin: '0 0 14px', paddingLeft: 20, fontSize: 14.5, color: '#374151' }}>
                <li>Só é coletada enquanto você tem entrega em andamento ou está online para a loja.</li>
                <li>Só a sua loja vê, para acompanhar a entrega e responder o cliente. Não é vendida nem usada em anúncios.</li>
                <li>Para sozinha quando as entregas acabam, você fica offline ou sai do app. Enquanto estiver ligada, aparece uma notificação.</li>
              </ul>
              <p style={{ margin: '0 0 16px', fontSize: 13.5, color: '#4b5563' }}>
                Ao aceitar, o celular vai pedir a permissão: escolha <strong>Permitir o tempo todo</strong> (ou “Sempre”).
              </p>
              <div style={{ display: 'flex', gap: 10 }}>
                <button type="button" onClick={() => setAvisoRastreio(false)}
                  style={{ flex: 1, background: '#ffffff', border: '1.5px solid #9ca3af', color: '#111827', borderRadius: 10, padding: '12px 14px', cursor: 'pointer', fontSize: 15, fontWeight: 700 }}>
                  Recusar
                </button>
                <button type="button" onClick={confirmarAvisoRastreio}
                  style={{ flex: 1, background: '#16a34a', border: 'none', color: '#ffffff', borderRadius: 10, padding: '12px 14px', cursor: 'pointer', fontSize: 15, fontWeight: 800 }}>
                  Aceitar
                </button>
              </div>
            </div>
          </div>
        )}

        {!rastreioNativo && <div style={{
          display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10,
          border: `1px solid ${permGps === 'granted' ? '#16a34a' : '#f59e0b'}`,
          background: permGps === 'granted' ? 'rgba(34,197,94,.08)' : 'rgba(245,158,11,.10)',
          borderRadius: 10, padding: '10px 12px',
        }}>
          <div style={{ minWidth: 0 }}>
            <div style={{ fontWeight: 800, fontSize: 13.5, color: 'var(--text)' }}>
              {permGps === 'granted' ? '📍 Localização ligada' : '📍 Localização desligada'}
            </div>
            <div style={{ fontSize: 12, color: 'var(--text-muted)', lineHeight: 1.45 }}>
              {permGps === 'granted'
                ? (minhaPos ? 'A loja consegue ver onde você está.' : 'Procurando o sinal do GPS…')
                : permGps === 'denied'
                  ? 'Está bloqueada no navegador. Toque em Ativar que eu explico como liberar.'
                  : 'A loja não consegue ver onde você está pra responder o cliente.'}
            </div>
          </div>
          {permGps !== 'granted' && (
            <button type="button" onClick={pedirGps}
              style={{ flexShrink: 0, background: '#f59e0b', border: 'none', color: '#fff', borderRadius: 8, padding: '9px 14px', cursor: 'pointer', fontSize: 13, fontWeight: 800 }}>
              Ativar
            </button>
          )}
        </div>}

        {/* Passo a passo do navegador QUE ELE ESTÁ USANDO. */}
        {ajudaGps && permGps !== 'granted' && (
          <div style={{
            marginTop: 8, border: '1px solid #f59e0b', borderRadius: 10, padding: '12px 14px',
            background: 'rgba(245,158,11,.08)', fontSize: 13, color: 'var(--text)', lineHeight: 1.6,
          }}>
            <div style={{ fontWeight: 800, marginBottom: 6 }}>Como liberar neste aparelho</div>
            {navegador === 'safari-ios' ? (
              <ol style={{ margin: 0, paddingLeft: 18 }}>
                <li>Toque no ícone <strong>“ᴀA”</strong> (ou no ícone à esquerda do endereço, em cima).</li>
                <li>Escolha <strong>Ajustes do Site</strong>.</li>
                <li>Em <strong>Localização</strong>, marque <strong>Permitir</strong> (ou “Perguntar”).</li>
                <li>Volte aqui e toque em <strong>Ativar</strong> de novo.</li>
                <li>Se não aparecer Localização ali: <strong>Ajustes</strong> do aparelho →
                  <strong> Privacidade e Segurança</strong> → <strong>Serviços de Localização</strong> →
                  <strong> Safari</strong> → <strong>Ao Usar o App</strong>.</li>
              </ol>
            ) : navegador === 'safari-mac' ? (
              <ol style={{ margin: 0, paddingLeft: 18 }}>
                <li>Menu <strong>Safari</strong> → <strong>Ajustes para entregas.fwcinter.com…</strong></li>
                <li>Em <strong>Localização</strong>, escolha <strong>Permitir</strong>.</li>
                <li>Volte aqui e toque em <strong>Ativar</strong> de novo.</li>
                <li>Se estiver cinza: <strong>Ajustes do Sistema</strong> → <strong>Privacidade e Segurança</strong> →
                  <strong> Serviços de Localização</strong> → ligue o <strong>Safari</strong>.</li>
              </ol>
            ) : (
              <ol style={{ margin: 0, paddingLeft: 18 }}>
                <li>Toque no <strong>cadeado</strong> (ou no ícone ao lado do endereço, em cima).</li>
                <li>Toque em <strong>Permissões</strong> (ou “Configurações do site”).</li>
                <li>Em <strong>Localização</strong>, escolha <strong>Permitir</strong>.</li>
                <li>Volte aqui e toque em <strong>Ativar</strong> de novo.</li>
              </ol>
            )}
          </div>
        )}
      </div>

      {/* Barra da fila (E4) — só quando a loja usa fila por ordem de chegada */}
      {filaAtiva && (
        <div style={{ maxWidth: 560, margin: '0 auto', padding: '14px 16px 0' }}>
          {!fila.online ? (
            <div style={filaBox('#6b7280')}>
              <div>
                <div style={{ fontWeight: 800, color: 'var(--text)' }}>⚪ Você está offline</div>
                <div style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>Fique online ao chegar na loja para entrar na fila.</div>
              </div>
              <button type="button" onClick={ficarOnline} disabled={filaBusy} style={btnFila('#16a34a')}>
                🟢 Ficar online
              </button>
            </div>
          ) : fila.pausado ? (
            <div style={filaBox('#f59e0b')}>
              <div>
                <div style={{ fontWeight: 800, color: 'var(--text)' }}>⏸️ Vez finalizada — em pausa</div>
                <div style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>Quando voltar, entre de novo no fim da fila.</div>
              </div>
              <button type="button" onClick={voltarFila} disabled={filaBusy} style={btnFila('#7c3aed')}>
                ↩️ Voltar pra fila
              </button>
            </div>
          ) : (
            <div style={filaBox(fila.na_vez ? '#16a34a' : '#2563eb')}>
              <div>
                <div style={{ fontWeight: 800, color: 'var(--text)' }}>
                  {fila.na_vez ? '🟢 É a SUA VEZ' : `🟢 Online · você é o Nº ${fila.posicao}`}
                </div>
                <div style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>
                  {fila.na_vez
                    ? `Você pode aceitar as entregas. (${fila.total_fila} na fila)`
                    : `Aguarde sua vez — ${fila.total_fila} na fila.`}
                </div>
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <button type="button" onClick={finalizarVez} disabled={filaBusy} style={btnFila('#f59e0b')}>
                  Finalizar minha vez
                </button>
                <button type="button" onClick={ficarOffline} disabled={filaBusy}
                  style={{ background: 'none', border: '1px solid var(--border, #2a2a3a)', color: 'var(--text-muted)', borderRadius: 8, padding: '6px 12px', cursor: 'pointer', fontSize: 12.5 }}>
                  Ficar offline
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Abas */}
      <div style={{ maxWidth: 560, margin: '0 auto', padding: '14px 16px 0', display: 'flex', gap: 8 }}>
        {[
          { id: 'disponiveis', label: `Disponíveis${disponiveis.length ? ` (${disponiveis.length})` : ''}` },
          { id: 'minhas', label: `Aceitas${minhas.length ? ` (${minhas.length})` : ''}` },
          { id: 'historico', label: 'Histórico' },
        ].map(t => (
          <button key={t.id} type="button" onClick={() => setAba(t.id)}
            style={{
              flex: 1, padding: '9px 0', borderRadius: 10, cursor: 'pointer', fontWeight: 700, fontSize: 13,
              border: `1.5px solid ${aba === t.id ? '#7c3aed' : 'var(--border, #2a2a3a)'}`,
              background: aba === t.id ? 'rgba(124,58,237,.15)' : 'transparent',
              color: aba === t.id ? '#a78bfa' : 'var(--text)',
            }}>
            {t.label}
          </button>
        ))}
      </div>

      {/* Busca por nº/código/cliente/endereço — ajuda quando tem muito pedido */}
      {aba !== 'historico' && (
        <div style={{ maxWidth: 560, margin: '0 auto', padding: '12px 16px 0' }}>
          <div style={{ position: 'relative', display: 'flex', alignItems: 'center' }}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="var(--text-muted)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"
              style={{ position: 'absolute', left: 12, pointerEvents: 'none' }} aria-hidden="true">
              <circle cx="11" cy="11" r="8" /><line x1="21" y1="21" x2="16.65" y2="16.65" />
            </svg>
            <input
              type="search"
              inputMode="search"
              value={busca}
              onChange={e => setBusca(e.target.value)}
              placeholder="Buscar por nº, código, cliente ou endereço"
              style={{
                width: '100%', padding: '11px 12px 11px 38px', borderRadius: 10, fontSize: 14,
                border: '1.5px solid var(--border, #2a2a3a)', background: 'var(--surface, #16161f)',
                color: 'var(--text)', boxSizing: 'border-box',
              }}
            />
            {busca && (
              <button type="button" onClick={() => setBusca('')} aria-label="Limpar busca"
                style={{ position: 'absolute', right: 8, background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-muted)', fontSize: 18, lineHeight: 1, padding: 6 }}>
                ×
              </button>
            )}
          </div>
        </div>
      )}

      <main style={{ maxWidth: 560, margin: '0 auto', padding: 16, display: 'flex', flexDirection: 'column', gap: 14 }}>
        {aba !== 'historico' ? (
          loading ? (
            <p style={{ textAlign: 'center', color: 'var(--text-muted)', padding: 30 }}>Carregando...</p>
          ) : aba === 'minhas' ? (
            /* ── Entregas que EU aceitei (seguir rota / dar saída / confirmar) ── */
            minhas.length === 0 ? (
              <div style={{ textAlign: 'center', color: 'var(--text-muted)', padding: 40 }}>
                <div style={{ fontSize: 40, marginBottom: 8 }}>🛵</div>
                Você não aceitou nenhuma entrega ainda. Veja as prontas na aba <strong>Disponíveis</strong>.
              </div>
            ) : minhasF.length === 0 ? (
              <div style={{ textAlign: 'center', color: 'var(--text-muted)', padding: 40 }}>
                <div style={{ fontSize: 40, marginBottom: 8 }}>🔍</div>
                Nenhuma entrega encontrada pra <strong>“{busca}”</strong>.
              </div>
            ) : (
              <>
                {paradasUnicas(naRota, empresa) >= 2 && (
                  <a href={rotaMultiplaUrl(naRota, empresa, minhaPos)} target="_blank" rel="noopener noreferrer"
                    style={{ ...btnPrimario('#7c3aed'), display: 'block', textAlign: 'center', textDecoration: 'none' }}>
                    🗺️ Rota de todas ({paradasUnicas(naRota, empresa)} paradas)
                    {foraDaRota.size > 0 && (
                      <span style={{ display: 'block', fontSize: 11.5, fontWeight: 700, opacity: .85, marginTop: 2 }}>
                        {foraDaRota.size} fora da rota
                      </span>
                    )}
                  </a>
                )}
                {minhas.filter(p => p.status === 'confirmado' || p.status === 'em_preparo' || p.status === 'pronto').length >= 2 && (
                  <button type="button" onClick={() => sairComTodas(minhas)}
                    style={{ alignSelf: 'flex-end', fontSize: 12.5, fontWeight: 800, color: '#fff', background: '#16a34a', border: 'none', borderRadius: 20, padding: '7px 14px', cursor: 'pointer' }}>
                    🛵 Sair com todas ({minhas.filter(p => p.status === 'confirmado' || p.status === 'em_preparo' || p.status === 'pronto').length})
                  </button>
                )}
                {minhasF.map(p => (
                  <CardEntrega key={p.id} pedido={p} mine bebidas={bebidasDoPedido(p)} exigeCodigo={exigeCodigo} descontos={descontosEntrega} tempoEntregaMax={empresa?.tempo_entrega_max} empresa={empresa}
                    ordemRota={ordemRota.get(p.id)} totalRota={ordemRota.size}
                    checagemEndereco={checagem.get(p.id)}
                    foraDaRota={foraDaRota.has(p.id)} onAlternarRota={alternarForaDaRota}
                    onSair={sairParaEntrega} onConfirmar={confirmarEntrega}
                    onConfirmarIfood={confirmarEntregaIfood} onDesistir={desistirEntrega} />
                ))}
              </>
            )
          ) : (
            /* ── Disponíveis pra aceitar ── */
            !emAtividade ? (
              <div style={{ textAlign: 'center', color: 'var(--text-muted)', padding: 40 }}>
                Fique <strong>online</strong> para ver as entregas disponíveis.
              </div>
            ) : disponiveis.length === 0 ? (
              <div style={{ textAlign: 'center', color: 'var(--text-muted)', padding: 40 }}>
                <div style={{ fontSize: 40, marginBottom: 8 }}>📭</div>
                Nenhum pedido no momento. Os pedidos da cozinha aparecem aqui.
              </div>
            ) : disponiveisF.length === 0 ? (
              <div style={{ textAlign: 'center', color: 'var(--text-muted)', padding: 40 }}>
                <div style={{ fontSize: 40, marginBottom: 8 }}>🔍</div>
                Nenhum pedido encontrado pra <strong>“{busca}”</strong>.
              </div>
            ) : disponiveisF.map(p => (
              <CardEntrega key={p.id} pedido={p} mine={false} bebidas={bebidasDoPedido(p)} exigeCodigo={exigeCodigo} descontos={descontosEntrega} tempoEntregaMax={empresa?.tempo_entrega_max} empresa={empresa} onAceitar={podeAceitar ? aceitar : undefined} />
            ))
          )
        ) : (
          /* ── Histórico de entregas concluídas ── */
          histLoading ? (
            <p style={{ textAlign: 'center', color: 'var(--text-muted)', padding: 30 }}>Carregando...</p>
          ) : historico.length === 0 ? (
            <div style={{ textAlign: 'center', color: 'var(--text-muted)', padding: 40 }}>
              <div style={{ fontSize: 40, marginBottom: 8 }}>📭</div>
              Você ainda não concluiu nenhuma entrega.
            </div>
          ) : (
            <>
              {taxaEditando && (
                <ModalTaxaMotoboy
                  pedido={taxaEditando}
                  onFechar={() => setTaxaEditando(null)}
                  onSalvo={patch => setHistorico(prev => prev.map(x => (x.id === taxaEditando.id ? { ...x, ...patch } : x)))}
                />
              )}
              {(() => {
                const base = historico.filter(p => dentroDoPeriodo(p.created_at, periodoHist))
                const pend = base.filter(p => !p.entregador_pago)
                const pagos = base.filter(p => p.entregador_pago)
                // Ganho LÍQUIDO: taxa cheia, menos o desconto da corrida.
                const descontos = descontosEntrega
                const ganho = p => ganhoDaCorrida(descontos, p)
                const soma = arr => arr.reduce((s, p) => s + ganho(p), 0)
                // Prestação de contas: o que ele recebeu dos clientes e tem que repassar (mesma conta do gestor).
                const naMao = pend.reduce((acc, p) => {
                  for (const x of partesCobranca(p)) if (x.tipo !== 'conta') acc[x.tipo] = (acc[x.tipo] || 0) + Number(x.valor || 0)
                  return acc
                }, {})
                // Só o dinheiro em espécie entra na conta; maquininha e PIX aparecem só pra ele conferir.
                const totalNaMao = naMao.dinheiro || 0
                const aPagarMim = soma(pend)
                const saldoConta = totalNaMao - aPagarMim
                const dataDe = p => new Date(p.created_at).toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit', year: '2-digit' })
                const grupos = arr => {
                  const g = {}
                  for (const p of arr) (g[dataDe(p)] ??= []).push(p)
                  return Object.entries(g)
                }
                const Card = (p) => (
                  <div key={p.id} role="button" tabIndex={0}
                    onClick={() => setDetalheHist(p)}
                    onKeyDown={e => { if (e.key === 'Enter') setDetalheHist(p) }}
                    style={{ background: 'var(--surface, #16161f)', border: '1px solid var(--border, #2a2a3a)', borderRadius: 12, padding: 14, cursor: 'pointer' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                      <span style={{ fontWeight: 800, color: 'var(--text)' }}>#{p.numero_pedido ?? p.id.slice(-4).toUpperCase()}</span>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        {empresa?.entregador_digita_valor && !p.entregador_pago && (
                          <button type="button" title="Editar a taxa desta corrida"
                            onClick={e => { e.stopPropagation(); setTaxaEditando(p) }}
                            style={{ fontSize: 13, padding: '3px 8px', borderRadius: 8, cursor: 'pointer', border: '1px solid var(--border, #2a2a3a)', background: 'transparent' }}>✏️</button>
                        )}
                        <strong style={{ color: '#16a34a' }}
                          title={temValorDigitado(p) ? (p.valor_entregador_origem === 'calculado' ? 'Taxa calculada pelo sistema' : p.valor_entregador_origem === 'promo' ? 'Taxa cheia (a loja deu desconto no frete)' : 'Taxa que você editou') :descontoDoPedido(descontos, p) > 0 ? `Taxa ${fmt(p.taxa_entrega)} − ${rotuloDoDesconto(p)} ${fmt(descontoDoPedido(descontos, p))}` : 'Taxa de entrega'}>{fmt(ganho(p))}</strong>
                        {p.entregador_pago
                          ? <span style={{ fontSize: 11, fontWeight: 800, color: '#16a34a', background: 'rgba(34,197,94,.14)', padding: '2px 8px', borderRadius: 20 }}>✓ Pago</span>
                          : <span style={{ fontSize: 11, fontWeight: 800, color: '#f59e0b', background: 'rgba(245,158,11,.14)', padding: '2px 8px', borderRadius: 20 }}>A receber</span>}
                      </div>
                    </div>
                    <div style={{ fontSize: 13.5, color: 'var(--text)', marginTop: 4 }}>{p.cliente_nome || 'Cliente'}</div>
                    <div style={{ fontSize: 12.5, color: 'var(--text-muted)', marginTop: 2 }}>{[[p.endereco_rua, p.endereco_numero].filter(Boolean).join(', '), [p.endereco_bairro, p.endereco_cidade].filter(Boolean).join(', ')].filter(Boolean).join(' — ')}</div>
                    <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 4 }}>
                      {new Date(p.created_at).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}{p.forma_pagamento ? ` · ${ehDividido(p) ? textoPagamento(p) : p.forma_pagamento}` : ''}
                      {descontoDoPedido(descontos, p) > 0 && <span style={{ color: '#f59e0b' }}> · {rotuloDoDesconto(p)} −{fmt(descontoDoPedido(descontos, p))}</span>}
                    </div>
                    <div style={{ fontSize: 12, fontWeight: 800, color: '#7c3aed', marginTop: 6 }}>Ver detalhes →</div>
                  </div>
                )
                return (
                  <>
                    <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--text-muted)' }}>Ganhos de hoje — zera todo dia</div>
                    <div style={{ display: 'flex', gap: 8 }}>
                      <div style={{ flex: 1, textAlign: 'center', background: 'var(--surface,#16161f)', border: '1px solid var(--border,#2a2a3a)', borderRadius: 12, padding: '10px 4px' }}>
                        <div style={{ fontSize: 17, fontWeight: 800, color: '#f59e0b' }}>{fmt(soma(pend))}</div>
                        <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>A receber ({pend.length})</div>
                      </div>
                      <div style={{ flex: 1, textAlign: 'center', background: 'var(--surface,#16161f)', border: '1px solid var(--border,#2a2a3a)', borderRadius: 12, padding: '10px 4px' }}>
                        <div style={{ fontSize: 17, fontWeight: 800, color: '#16a34a' }}>{fmt(soma(pagos))}</div>
                        <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>Recebido ({pagos.length})</div>
                      </div>
                    </div>

                    <div style={{ background: 'var(--surface,#16161f)', border: '1px solid var(--border,#2a2a3a)', borderRadius: 12, padding: 14, display: 'flex', flexDirection: 'column', gap: 6, fontSize: 14 }}>
                      <div style={{ fontWeight: 800, color: 'var(--text)', marginBottom: 2 }}>Prestação de contas</div>
                      {[['dinheiro', '💵 Dinheiro em espécie'], ['cartao', '💳 Maquininha (só pra conferir)'], ['pix', '📱 PIX não confirmado']].map(([k, lab]) => (
                        (k !== 'pix' || naMao.pix > 0) && (
                          <div key={k} style={{ display: 'flex', justifyContent: 'space-between' }}>
                            <span style={{ color: 'var(--text-muted)' }}>{lab}</span>
                            <strong>{fmt(naMao[k] || 0)}</strong>
                          </div>
                        )
                      ))}
                      <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                        <span style={{ color: 'var(--text-muted)' }}>− Minhas corridas ({pend.length})</span>
                        <strong style={{ color: '#f59e0b' }}>− {fmt(aPagarMim)}</strong>
                      </div>
                      <div style={{ display: 'flex', justifyContent: 'space-between', borderTop: '1px solid var(--border,#2a2a3a)', paddingTop: 8, marginTop: 2, fontWeight: 800 }}>
                        <span>{saldoConta >= 0 ? 'Eu repasso pra loja' : 'A loja me paga'}</span>
                        <span style={{ color: saldoConta >= 0 ? '#16a34a' : '#f59e0b', fontSize: 17 }}>{fmt(Math.abs(saldoConta))}</span>
                      </div>
                    </div>

                    {/* Uma faixa por tipo de corrida: quem desconta no iFood e na
                        loja vê os dois, quem só usa um vê só o dele. */}
                    {[['iFood', descontos.ifood, base.filter(p => p.origem === 'ifood')],
                      ['loja', descontos.loja, base.filter(p => p.origem !== 'ifood')]].map(([rot, val, ps]) => (
                      val && ps.length > 0 ? (
                        <div key={rot} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', background: 'rgba(245,158,11,.10)', border: '1px solid #f59e0b', borderRadius: 12, padding: '9px 14px', fontSize: 12.5, color: 'var(--text-muted)' }}>
                          <span>{rot}: {val.pct ? `${textoDoDesconto(val)} da taxa` : textoDoDesconto(val)}/corrida já descontado · {ps.length} corrida{ps.length > 1 ? 's' : ''}</span>
                          <strong style={{ color: '#f59e0b' }}>−{fmt(ps.reduce((s, p) => s + descontoDoPedido(descontos, p), 0))}</strong>
                        </div>
                      ) : null
                    ))}

                    <div style={{ fontSize: 14, fontWeight: 800, color: '#f59e0b', marginTop: 4 }}>A receber</div>
                    {pend.length === 0
                      ? <div style={{ fontSize: 13, color: 'var(--text-muted)' }}>Nada pendente. 🎉</div>
                      : grupos(pend).map(([data, ps]) => (
                        <div key={data} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                          <div style={{ fontSize: 12, fontWeight: 700, color: 'var(--text-muted)', marginTop: 4 }}>{data} · {fmt(soma(ps))}</div>
                          {ps.map(Card)}
                        </div>
                      ))}

                    <div style={{ fontSize: 14, fontWeight: 800, color: '#16a34a', marginTop: 12 }}>Recebidas</div>
                    {pagos.length === 0
                      ? <div style={{ fontSize: 13, color: 'var(--text-muted)' }}>Nenhuma paga ainda.</div>
                      : grupos(pagos).map(([data, ps]) => (
                        <div key={data} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                          <div style={{ fontSize: 12, fontWeight: 700, color: 'var(--text-muted)', marginTop: 4 }}>{data} · {fmt(soma(ps))}</div>
                          {ps.map(Card)}
                        </div>
                      ))}
                  </>
                )
              })()}
            </>
          )
        )}
      </main>

      {detalheHist && (
        <DetalheCorrida pedido={detalheHist} descontos={descontosEntrega} empresa={empresa}
          onFechar={() => setDetalheHist(null)} />
      )}
    </div>
  )
}
