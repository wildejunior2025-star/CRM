import { useState, useEffect, useMemo, useRef } from 'react'
import { Navigate, useLocation, useNavigate } from 'react-router-dom'
import { freteDesconto } from '../lib/freteDesconto'
import { supabase } from '../lib/supabaseClient'
import { registrarIndicacao } from '../lib/indicacao'
import { getEnderecoAtivo } from '../utils/enderecoPortal'
import { registrarPedido } from '../lib/meusPedidos'
import { iniciarCheckout } from '../lib/tracking'
import { marcarEtapa, anotarContato } from '../lib/funil'
import { formasAtivas, repassePct, FORMAS_VALE } from '../lib/constants'
import { precoPorQuantidade } from '../lib/precoQuantidade'
import { itensForaDoHorario } from '../lib/horarioCategoria'
import { carregarExcecoes, abertaAgora, hojeBR } from '../lib/feriados'
import { diasParaAgendar, paraISO, rotuloAgendado } from '../lib/agendamento'
import CalendarioEncomenda from '../components/CalendarioEncomenda'
import 'leaflet/dist/leaflet.css'
import './DeliveryCheckout.css'
import { documentoValido } from '../lib/documento'

// Cliente lembrado no aparelho (Opção A — login sem senha)
const LS_CLIENTE = 'lojaonline_cliente'

const ESTADOS_BR = [
  { uf: 'AC', nome: 'Acre' },
  { uf: 'AL', nome: 'Alagoas' },
  { uf: 'AP', nome: 'Amapá' },
  { uf: 'AM', nome: 'Amazonas' },
  { uf: 'BA', nome: 'Bahia' },
  { uf: 'CE', nome: 'Ceará' },
  { uf: 'DF', nome: 'Distrito Federal' },
  { uf: 'ES', nome: 'Espírito Santo' },
  { uf: 'GO', nome: 'Goiás' },
  { uf: 'MA', nome: 'Maranhão' },
  { uf: 'MT', nome: 'Mato Grosso' },
  { uf: 'MS', nome: 'Mato Grosso do Sul' },
  { uf: 'MG', nome: 'Minas Gerais' },
  { uf: 'PA', nome: 'Pará' },
  { uf: 'PB', nome: 'Paraíba' },
  { uf: 'PR', nome: 'Paraná' },
  { uf: 'PE', nome: 'Pernambuco' },
  { uf: 'PI', nome: 'Piauí' },
  { uf: 'RJ', nome: 'Rio de Janeiro' },
  { uf: 'RN', nome: 'Rio Grande do Norte' },
  { uf: 'RS', nome: 'Rio Grande do Sul' },
  { uf: 'RO', nome: 'Rondônia' },
  { uf: 'RR', nome: 'Roraima' },
  { uf: 'SC', nome: 'Santa Catarina' },
  { uf: 'SP', nome: 'São Paulo' },
  { uf: 'SE', nome: 'Sergipe' },
  { uf: 'TO', nome: 'Tocantins' },
]

function IconArrowLeft() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M19 12H5M12 5l-7 7 7 7" />
    </svg>
  )
}

function IconPix() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d="m7 7 10 10M17 7 7 17" />
      <circle cx="12" cy="12" r="9" />
    </svg>
  )
}

function IconMoney() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <rect x="2" y="6" width="20" height="12" rx="2" />
      <circle cx="12" cy="12" r="2" />
      <path d="M6 12h.01M18 12h.01" />
    </svg>
  )
}

function IconCard() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <rect x="2" y="5" width="20" height="14" rx="2" />
      <line x1="2" y1="10" x2="22" y2="10" />
    </svg>
  )
}

function IconCheck() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
      <polyline points="20 6 9 17 4 12" />
    </svg>
  )
}

function fmt(n) {
  return Number(n).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

const NOME_PAG = { pix: 'PIX', pix_entrega: 'PIX na entrega', dinheiro: 'Dinheiro', credito: 'Crédito', debito: 'Débito', cartao: 'Cartão', pluxee: 'Pluxee', alelo: 'Alelo', vr: 'VR', ticket: 'Ticket' }

function fmtTelefone(val) {
  const digits = val.replace(/\D/g, '').slice(0, 11)
  if (digits.length <= 2) return digits
  if (digits.length <= 6) return `(${digits.slice(0, 2)}) ${digits.slice(2)}`
  if (digits.length <= 10) return `(${digits.slice(0, 2)}) ${digits.slice(2, 6)}-${digits.slice(6)}`
  return `(${digits.slice(0, 2)}) ${digits.slice(2, 7)}-${digits.slice(7)}`
}

// ── Taxa de entrega por distância (mesma regra do gestor/bot) ────────────────
// Normaliza bairro pra casar cliente <-> config (mesma regra da tela Raio de Entrega).
// Abreviações que a loja escreve de um jeito e o cliente de outro. Sem isto,
// "Nossa Sra. da Apresentação" (como a loja cadastrou) não casa com "Nossa
// Senhora da Apresentação" (como o cliente digita) e o pedido sai sem taxa.
const ABREV_BAIRRO = {
  sra: 'senhora', sr: 'senhor', sto: 'santo', sta: 'santa',
  n: 'nossa', na: 'nossa', jd: 'jardim', pq: 'parque',
  vl: 'vila', cj: 'conjunto', res: 'residencial', pres: 'presidente',
}
function normBairro(s) {
  return (s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim()
    // Tudo que não é letra nem número vira espaço: ponto de "Sra.", vírgula,
    // traço e principalmente o apóstrofo, que vem reto do teclado do
    // computador e CURVO do teclado do celular — "Olho d'água" e "Olho d’água"
    // precisam dar na mesma coisa, aqui e na trava do banco (mig 0277).
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/^bairro /, '')
    .split(' ')
    .map(p => ABREV_BAIRRO[p] ?? p)
    .join(' ')
    .trim()
}
// Nome de lugar comparável — serve pra rua e pra bairro. Tira o tipo do
// logradouro ("Rua", "Av.") porque o OpenStreetMap escreve por extenso o que o
// cliente abrevia, e o tipo não distingue nada: quem manda é o nome.
const TIPO_LOGRADOURO = /^(r|rua|av|avenida|tv|travessa|al|alameda|pc|praca|rod|rodovia|estr|estrada|via|lot|loteamento)\s+/
function nomeLugar(s) {
  return normBairro(s).replace(TIPO_LOGRADOURO, '').trim()
}
// Os dois nomes falam do mesmo lugar? Tolerante de propósito: "Nossa Senhora da
// Apresentação" x "Nossa Sra. da Apresentação", "Amarante" x "Novo Amarante".
// Faltando um dos lados, responde SIM — ausência de informação não desmente
// nada, e negar aqui viraria pino recusado à toa.
function mesmoLugar(a, b) {
  const x = nomeLugar(a), y = nomeLugar(b)
  if (!x || !y) return true
  return x.includes(y) || y.includes(x)
}
// Acha a linha da tabela de bairros da loja pro bairro que veio no endereço.
//
// Não dá pra exigir nome igualzinho: a loja escreve "Nossa Senhora" e o CEP
// devolve "Nossa Senhora da Apresentação"; escreve "Amarante" e vem "Novo
// Amarante". Com igualdade pura a taxa cadastrada simplesmente não pegava e o
// pedido caía na tabela por quilômetro sem ninguém entender por quê.
//
// A ordem: nome igual > o nome cadastrado aparece dentro do que veio > o que
// veio aparece dentro do nome cadastrado. Nos dois casos de "aparece dentro",
// ganha o nome MAIS ESPECÍFICO — senão "Redinha" roubaria o endereço de
// "Redinha Nova", que tem taxa própria.
//
// Bairro com o mesmo nome em duas cidades (mig 0411): o "Jardins" de São Gonçalo
// e o de Extremoz. Bairro sem cidade no nome é bairro da cidade da LOJA; endereço
// de outra cidade procura antes "<bairro> de <cidade>" e depois a linha da
// cidade ("Extremoz"). Mesma régua da taxa_entrega_esperada do banco.
const semConectivo = s => normBairro(s).replace(/\b(de|do|da|dos|das)\b/g, ' ').replace(/\s+/g, ' ').trim()
function acharBairroCfg(lista, bairroCliente, cidadeCliente, cidadeLoja) {
  const n = normBairro(bairroCliente)
  if (!Array.isArray(lista)) return null
  const cid = semConectivo(cidadeCliente), cidL = semConectivo(cidadeLoja)
  if (cid.length >= 3 && (!cidL || (!cid.includes(cidL) && !cidL.includes(cid)))) {
    const sc = lista.map(b => ({ cfg: b, nome: semConectivo(b?.bairro ?? '') }))
    const alvo = n ? semConectivo(`${bairroCliente} ${cidadeCliente}`) : null
    const achou = (alvo && sc.find(x => x.nome === alvo)) || sc.find(x => x.nome === cid)
    if (achou) return achou.cfg
  }
  if (!n) return null
  const cfgs = lista
    .map(b => ({ cfg: b, nome: normBairro(b?.bairro ?? '') }))
    .filter(x => x.nome)

  const exato = cfgs.find(x => x.nome === n)
  if (exato) return exato.cfg

  const dentro = cfgs.filter(x => x.nome.length >= 3 && n.includes(x.nome))
    .sort((a, b) => b.nome.length - a.nome.length)[0]
  if (dentro) return dentro.cfg

  const contem = cfgs.filter(x => n.length >= 3 && x.nome.includes(n))
    .sort((a, b) => a.nome.length - b.nome.length)[0]
  return contem ? contem.cfg : null
}
// Chave do endereço — tem que dar a MESMA string que a chave_endereco() do banco
// (mig 0160), senão o pino salvo nunca casaria com o endereço da tela.
// O BAIRRO fica de fora de propósito (mig 0162): é o campo que o cliente escreve
// diferente a cada pedido ("Potengi" e "Panatis _1" pra mesma casa), e uma
// digitação nova descartaria o pino certo. Rua + número + cidade já identifica a
// casa, porque a chave só decide se o pino DAQUELE cliente ainda serve.
function chaveEndereco({ rua, numero, cidade } = {}) {
  const junto = [rua, numero, cidade]
    .map(v => String(v ?? '').trim())
    .filter(Boolean)
    .join(' ')
  return junto
    .normalize('NFD').replace(/[̀-ͯ]/g, '') // tira acento, igual ao unaccent
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim() || null
}
function haversineKm(lat1, lng1, lat2, lng2) {
  const R = 6371
  const dLat = (lat2 - lat1) * Math.PI / 180
  const dLng = (lng2 - lng1) * Math.PI / 180
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLng / 2) ** 2
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a))
}
const REGIAO_GRANDE_NATAL = [
  'Natal', 'São Gonçalo do Amarante', 'Parnamirim', 'Extremoz', 'Macaíba',
  'Ceará-Mirim', 'São José de Mipibu', 'Nísia Floresta', 'Monte Alegre',
]
// Municípios do estado (IBGE), guardados na memória: a varredura de rua usa a
// lista toda e ela não muda.
const _cidadesUf = {}
async function cidadesDoEstado(uf) {
  if (_cidadesUf[uf]) return _cidadesUf[uf]
  try {
    const r = await fetch(`https://servicodados.ibge.gov.br/api/v1/localidades/estados/${uf}/municipios`)
    const j = await r.json()
    if (Array.isArray(j)) return (_cidadesUf[uf] = j.map(m => m.nome))
  } catch { /* sem lista: fica só a região */ }
  return []
}
// KM PELA RUA (28/10/2026)
//
// A linha reta diz 1,5 km pra quem está do outro lado do canal, e o motoboy
// roda 2,5 km pela ponte. Loja com `taxa_pela_rua` cobra pelo caminho de moto
// que o Google calcula. Mesmo ponto não pergunta duas vezes (aqui e no servidor).
// Falhou (Google fora, cota)? Devolve null e quem chamou usa a linha reta —
// nunca deixa o cliente sem taxa.
const _kmRua = new Map()
async function kmPelaRua({ empresaId, origem, destino }) {
  if (!empresaId || !origem || !destino) return null
  const chave = `${origem.lat.toFixed(4)},${origem.lng.toFixed(4)}>${destino.lat.toFixed(4)},${destino.lng.toFixed(4)}`
  if (_kmRua.has(chave)) return _kmRua.get(chave)
  const pedido = (async () => {
    try {
      const base = import.meta.env.VITE_SUPABASE_URL ?? 'https://ycytrsqdvrviihkqfvno.supabase.co'
      const chaveApi = import.meta.env.VITE_SUPABASE_ANON_KEY
      const r = await fetch(`${base}/functions/v1/geocodificar-google`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', apikey: chaveApi, Authorization: `Bearer ${chaveApi}` },
        body: JSON.stringify({ acao: 'rota', empresa_id: empresaId, origem_lat: origem.lat, origem_lng: origem.lng, lat: destino.lat, lng: destino.lng }),
      })
      const g = await r.json()
      return g?.ok && typeof g.km === 'number' ? g.km : null
    } catch { return null }
  })()
  _kmRua.set(chave, pedido)
  const km = await pedido
  if (km == null) _kmRua.delete(chave) // erro não fica guardado: tenta de novo depois
  return km
}
// Km que entra na TABELA de faixas.
//
// `fator` (empresas.fator_rua) é quanto a rua dá a mais que a reta naquela
// loja: as faixas foram montadas na reta, então os km da rua são divididos por
// ele e a taxa média fica a de antes (28/10/2026). Fator 1 = km exato da rua.
//
// A conferência do banco ainda mede em linha reta e recusa taxa MENOR que a
// dela: nunca cobra abaixo da reta.
const kmCobrado = (kmRua, kmReta, fator = 1) =>
  (kmRua == null ? kmReta : Math.max(kmRua / (Number(fator) >= 1 ? Number(fator) : 1), kmReta))

// Km arredonda pra MEIA FAIXA MAIS PERTO antes de olhar a tabela (28/10/2026):
// 2,7 cobra 2,5 e 2,8 cobra 3. A conferência do banco (taxa_entrega_esperada,
// mig 0425) usa a mesma regra.
const meiaFaixa = km => Math.round(Number(km) * 2) / 2
function calcTaxaKm(faixas, distKm) {
  const arr = Array.isArray(faixas) ? [...faixas].sort((a, b) => a.km - b.km) : []
  if (!arr.length) return null
  const km = meiaFaixa(distKm)
  const faixa = arr.find(f => km <= Number(f.km)) ?? arr[arr.length - 1]
  return Number(faixa.taxa) || 0
}
// O Nominatim é gratuito e limita 1 consulta por segundo — ele engasga e às
// vezes simplesmente não responde. Sem tempo limite, a promessa fica pendurada
// e o cliente termina o pedido sem ponto nenhum (foi assim que pedido saiu com
// frete zero). 5s é mais que suficiente quando o serviço está de pé.
async function buscarJson(url, ms = 5000) {
  const ctrl = new AbortController()
  const t = setTimeout(() => ctrl.abort(), ms)
  try {
    const res = await fetch(url, { headers: { 'User-Agent': 'CRM-FWC/1.0' }, signal: ctrl.signal })
    if (!res.ok) return null
    return await res.json()
  } catch {
    return null
  } finally {
    clearTimeout(t)
  }
}

// Quantas palavras do que o cliente digitou aparecem no nome da rua. Serve pra
// duas coisas: ordenar a lista pelo que ele realmente escreveu, e saber se
// alguma rua casou INTEIRA — porque o ViaCEP casa pedaço, e pedaço engana.
function pontosDaRua(nomeRua, termo) {
  const limpa = (t) => String(t ?? '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim()
  const alvo = limpa(nomeRua)
  const palavras = limpa(termo).split(' ').filter(w => w.length >= 3)
  if (!palavras.length) return 0
  return palavras.filter(w => alvo.includes(w)).length
}
function ruaCasouInteira(nomeRua, termo) {
  const limpa = (t) => String(t ?? '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim()
  const palavras = limpa(termo).split(' ').filter(w => w.length >= 3)
  return palavras.length > 0 && pontosDaRua(nomeRua, termo) === palavras.length
}

// Busca a rua no ESTADO INTEIRO. O ViaCEP não sabe fazer isso — ele exige
// UF + cidade + rua, e por isso a busca do checkout só enxergava a cidade da
// loja. O OpenStreetMap aceita UF + rua e devolve em que cidade e bairro ela
// fica, que é exatamente a pergunta de quem mora na cidade vizinha.
//
// É a ÚLTIMA camada de propósito: o ViaCEP é a fonte oficial e traz o CEP
// certo; o OSM entra quando ele não tem resposta, e aí uma rua achada com o
// bairro e a cidade certos vale muito mais que uma lista vazia.
async function buscarRuaNoEstado(uf, termo) {
  if (!uf || !termo || termo.length < 3) return []
  const params = new URLSearchParams({
    street: termo, state: uf, country: 'Brazil',
    format: 'json', addressdetails: '1', limit: '8',
  })
  const d = await buscarJson(`https://nominatim.openstreetmap.org/search?${params}`, 6000)
  if (!Array.isArray(d)) return []
  return d.map(x => {
    const a = x.address ?? {}
    return {
      logradouro: a.road ?? a.pedestrian ?? a.footway ?? '',
      bairro:     a.suburb ?? a.neighbourhood ?? a.city_district ?? '',
      localidade: a.city ?? a.town ?? a.municipality ?? a.village ?? '',
      uf,
      cep:        String(a.postcode ?? '').replace(/[^0-9]/g, ''),
    }
  }).filter(r => r.logradouro && r.localidade)
}

// O ponto que voltou é MESMO o endereço que o cliente escreveu?
//
// O Nominatim quase nunca responde "não achei": ele devolve uma rua de nome
// parecido em outro canto da cidade, e a busca parece ter dado certo. Caso real
// de 20/09/2026, medido: "Rua Acari, 66, Nossa Senhora da Apresentação, Natal"
// — a casa fica a 1,6 km da loja — voltava como a Rua Acari da LAGOA SECA, a
// 7,3 km daqui. O CEP ia junto na busca e foi simplesmente ignorado: o ponto
// devolvido tinha outro CEP. Na tabela de km da loja isso é R$ 9 em vez de R$ 4,
// e do lado de cá ninguém enxergava o erro — o pino parecia certo no mapa.
//
// Então o ponto só vale se a RUA, o BAIRRO e a CIDADE que vêm com ele baterem
// com o que foi digitado. Quando não bate é melhor ficar SEM ponto: o checkout
// pede o pino no mapa e a taxa sai do lugar certo, em vez de sair errada com
// cara de certa.
function pontoConfere(item, { rua, bairro, cidade } = {}) {
  const a = item?.address
  if (!a) return true
  const ruaOsm = a.road ?? a.pedestrian ?? a.footway ?? ''
  // O OSM reparte o bairro em várias camadas (suburb, neighbourhood, quarter) e
  // qual delas guarda o nome que a pessoa usa muda de lugar pra lugar. Basta UMA
  // bater: em "Rua Acari, Boa Sorte, Nossa Senhora da Apresentação" o cliente
  // escreveu a de cima e o OSM pôs a de baixo em neighbourhood.
  const bairrosOsm = [a.suburb, a.neighbourhood, a.quarter, a.city_district, a.residential].filter(Boolean)
  const cidadeOsm = a.city ?? a.town ?? a.municipality ?? a.village ?? ''
  if (rua && ruaOsm && !mesmoLugar(rua, ruaOsm)) return false
  if (bairro && bairrosOsm.length && !bairrosOsm.some(b => mesmoLugar(bairro, b))) return false
  if (cidade && cidadeOsm && !mesmoLugar(cidade, cidadeOsm)) return false
  return true
}
// O GOOGLE ACHA A CASA; O MAPA GRATIS ACHA A RUA (25/10/2026)
//
// O buscador gratis e literal: "Rua Santa Maria 180" ele procura ao pe da letra
// e devolve outra rua parecida, ou o meio da via. O Google entende o endereco
// como gente fala e devolve a CASA — com o numero, o CEP e o nome certo da rua
// ("Santa Maria" virou "Santa Margarida Maria" num teste real do Agv).
//
// Isso importa aqui mais que em qualquer outra tela: e deste ponto que sai a
// TAXA DE ENTREGA. Ponto na rua errada e taxa errada, e o cliente so descobre
// quando a comida nao chega.
//
// Nao e obrigatorio: se a loja nao for identificada, se a cota do dia estourar
// ou se o Google cair, devolve nulo e o caminho antigo assume inteiro. Trocar
// de motor nao pode ser motivo pra ninguem ficar sem comprar.
async function geocodeGoogle({ empresaId, rua, numero, bairro, cidade, estado, cep }) {
  if (!empresaId || !rua) return null
  try {
    const base = import.meta.env.VITE_SUPABASE_URL ?? 'https://ycytrsqdvrviihkqfvno.supabase.co'
    const chave = import.meta.env.VITE_SUPABASE_ANON_KEY
    const r = await fetch(`${base}/functions/v1/geocodificar-google`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', apikey: chave, Authorization: `Bearer ${chave}` },
      body: JSON.stringify({ empresa_id: empresaId, rua, numero, bairro, cidade, estado, cep }),
    })
    const g = await r.json()
    if (!g?.ok || typeof g.lat !== 'number') return null
    // APPROXIMATE e centro de bairro/cidade — pior que o ponto da rua que o
    // caminho antigo acha. Nesse caso devolve nulo e deixa o antigo tentar.
    if (g.precisao === 'APPROXIMATE') return null
    return { lat: g.lat, lng: g.lng, precisao: g.precisao, partes: g.partes ?? null }
  } catch { return null }
}

// A LISTA DE RUAS TAMBEM TEM QUE SER A DO GOOGLE (25/10/2026)
//
// Trocar so o endereco->ponto nao bastou: a LISTA que o cliente escolhe vinha
// dos Correios, que procura o texto inteiro dentro do nome oficial. Digitando
// "av nascimento de castro 81" ele devolvia a mesma avenida tres vezes, em tres
// bairros, e ignorava o 81 — porque numero de casa nao existe no cadastro deles.
//
// O Google entende do jeito que a pessoa fala e ja devolve "Av. Nascimento de
// Castro, 81 - Lagoa Nova". E acha por NOME DE LUGAR, que e como muita gente
// explica onde mora ("perto da escola tal").
//
// O resultado dele vem com `place_id`: escolhendo um, o ponto depois sai exato,
// sem adivinhacao de grafia.
async function sugerirRuasGoogle({ empresaId, texto, lat, lng }) {
  if (!empresaId || !texto || texto.trim().length < 4) return []
  try {
    const base = import.meta.env.VITE_SUPABASE_URL ?? 'https://ycytrsqdvrviihkqfvno.supabase.co'
    const chave = import.meta.env.VITE_SUPABASE_ANON_KEY
    const r = await fetch(`${base}/functions/v1/geocodificar-google`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', apikey: chave, Authorization: `Bearer ${chave}` },
      body: JSON.stringify({ acao: 'sugerir', empresa_id: empresaId, texto: texto.trim(), lat, lng }),
    })
    const g = await r.json()
    if (!g?.ok || !Array.isArray(g.sugestoes)) return []
    return g.sugestoes.map(x => ({
      place_id: x.place_id, logradouro: x.titulo, bairro: x.detalhe,
      localidade: '', uf: '', cep: '', doGoogle: true,
    }))
  } catch { return [] }
}

async function geocodeEndereco({ empresaId, rua, numero, bairro, cidade, estado, cep } = {}) {
  // Google primeiro: e o unico que acha NUMERO DE CASA.
  const g = await geocodeGoogle({ empresaId, rua, numero, bairro, cidade, estado, cep })
  if (g) return g

  const uf = estado || ''
  const cepLimpo = String(cep || '').replace(/\D/g, '')
  // Todo ponto passa pela conferência antes de virar taxa — por isso o
  // `addressdetails` vai em TODAS as buscas: é ele que diz em que rua e em que
  // bairro o ponto caiu de verdade.
  const confere = d => (d?.[0] && pontoConfere(d[0], { rua, bairro, cidade })
    ? { lat: parseFloat(d[0].lat), lng: parseFloat(d[0].lon) }
    : null)
  // 1) Busca ESTRUTURADA com o CEP — bem mais precisa que a busca por texto
  //    (ajuda em endereços que a busca livre erra, tipo em São Gonçalo/RN).
  if (cepLimpo.length === 8) {
    const params = new URLSearchParams({
      street: [numero, rua].filter(Boolean).join(' '),
      city: cidade || '', state: uf, postalcode: cepLimpo,
      country: 'Brazil', format: 'json', limit: '1', addressdetails: '1',
    })
    const c = confere(await buscarJson(`https://nominatim.openstreetmap.org/search?${params}`))
    if (c) return c
  }
  // 2) Fallback: busca livre por texto (com o CEP junto quando tiver)
  {
    const q = [rua, numero, bairro, cidade, uf, cepLimpo].filter(s => s && String(s).trim()).join(', ')
    const c = confere(await buscarJson(`https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(q + ', Brasil')}&format=json&limit=1&addressdetails=1`))
    if (c) return c
  }
  // 3) O Nominatim limita 1 consulta por segundo e devolve vazio quando está
  //    apertado. Uma repetida depois de 1,2s costuma passar — e é a diferença
  //    entre calcular a taxa e obrigar o cliente a abrir o mapa.
  await new Promise(r => setTimeout(r, 1200))
  {
    const q = [rua, numero, bairro, cidade, uf].filter(s => s && String(s).trim()).join(', ')
    const c = confere(await buscarJson(`https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(q + ', Brasil')}&format=json&limit=1&addressdetails=1`))
    if (c) return c
  }
  return null
}
// Centro aproximado do bairro digitado — só pra CONFERIR se o pino não caiu
// num bairro totalmente diferente (geocode errado da rua, GPS fora do lugar).
// Não influencia a taxa; serve só pro aviso "pino longe do bairro".
async function geocodeBairro({ bairro, cidade, estado } = {}) {
  if (!bairro) return null
  try {
    const q = [bairro, cidade, estado, 'Brasil'].filter(s => s && String(s).trim()).join(', ')
    const res = await fetch(`https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(q)}&format=json&limit=1`, { headers: { 'User-Agent': 'CRM-FWC/1.0' } })
    const d = await res.json()
    if (d?.[0]) return { lat: parseFloat(d[0].lat), lng: parseFloat(d[0].lon) }
  } catch { /* ignora — sem centro do bairro, simplesmente não avisa */ }
  return null
}
async function reverseGeocode(lat, lng) {
  try {
    const res = await fetch(`https://nominatim.openstreetmap.org/reverse?lat=${lat}&lon=${lng}&format=json&addressdetails=1`, { headers: { 'User-Agent': 'CRM-FWC/1.0' } })
    const d = await res.json()
    const a = d?.address ?? {}
    return {
      rua: a.road || a.pedestrian || a.footway || '',
      bairro: a.suburb || a.neighbourhood || a.village || a.quarter || '',
      cidade: a.city || a.town || a.municipality || a.county || '',
      estado: String(a['ISO3166-2-lvl4'] || '').split('-')[1] || '',
      cep: String(a.postcode || '').replace(/\D/g, ''),
    }
  } catch { return null }
}

// ── Mapa: cliente arrasta o pino até a casa (ponto exato) ────────────────────
//
// Dois modos, o MESMO componente:
//   * embutido — vive dentro do formulário, sempre visível. Mapa escondido atrás
//     de botão quase ninguém abre, e quem não abre manda o entregador pro ponto
//     que o buscador chutou. Aberto na cara, o cliente vê o erro sozinho.
//   * modal — tela cheia, pro ajuste fino (arrastar num mapa pequeno, dentro de
//     uma página que rola, é briga de dedo).
function MapaLocalizador({ empresaIdMapa, pelaRua, fatorRua, storeLat, storeLng, raioKm, taxas, taxaBairro, bairroBloqueado, initial, endereco, exigeManual, embutido, autoLocalizar, forcado, onChange, onAmpliar, onConfirm, onClose }) {
  const mapRef = useRef(null)
  const mapObj = useRef(null)
  const pinRef = useRef(null)
  const interagiu = useRef(false) // cliente já mexeu no pino (arrasto/clique/GPS)?
  // Mesma informação do ref, mas em estado: o botão de confirmar precisa
  // re-renderizar quando o cliente finalmente mexe no pino.
  const [mexeu, setMexeu] = useState(false)
  // De ONDE veio o ponto quando o cliente nao arrastou: o GPS automatico conta
  // como ponto do cliente (vale pra taxa e pra travar no cadastro), mas nao pode
  // reescrever a rua que ele digitou — ele pode estar no trabalho pedindo pra
  // casa. Arrasto e clique continuam mandando no endereco, como antes.
  const origemGps = useRef(false)
  const marcarMexeu = (porGps = false) => { interagiu.current = true; origemGps.current = porGps; setMexeu(true) }
  const jaPediuLocal = useRef(false)
  // Valores de AGORA pra o retorno do GPS (ele chega depois, com a closure velha).
  const initialRef = useRef(initial)
  const enderecoRef = useRef(endereco)
  initialRef.current = initial
  enderecoRef.current = endereco
  // Conta o tempo só no modo forçado, pra liberar a saída de emergência.
  const [demorou, setDemorou] = useState(false)
  useEffect(() => {
    if (!forcado) return
    const t = setTimeout(() => setDemorou(true), 12000)
    return () => clearTimeout(t)
  }, [forcado])
  // Enquanto o Leaflet não chega, mapObj guarda a string 'montando' pra segurar
  // o lugar (ver o init). Quem for MEXER no mapa passa por aqui.
  const mapaPronto = () => (mapObj.current && mapObj.current !== 'montando' ? mapObj.current : null)
  const [coord, setCoord] = useState(initial || (storeLat ? { lat: Number(storeLat), lng: Number(storeLng) } : null))
  const [locLoading, setLocLoading] = useState(false)
  const [geoLoading, setGeoLoading] = useState(false)
  // O pino saiu do ponto inicial (loja)? Só deixa confirmar depois que o local
  // for definido de fato — pelo endereço geocodificado, por arrastar, clicar ou
  // GPS. Sem isso o cliente confirmava o pino parado em cima da loja.
  const [definido, setDefinido] = useState(!!initial)
  const [bairroCentro, setBairroCentro] = useState(null) // centro aprox. do bairro digitado

  // Acha o centro do bairro que o cliente informou (uma vez), só p/ conferência.
  useEffect(() => {
    let cancelado = false
    if (!endereco?.bairro) return
    geocodeBairro(endereco).then(g => { if (!cancelado) setBairroCentro(g) })
    return () => { cancelado = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [endereco?.bairro, endereco?.cidade, endereco?.estado])

  // Sem ponto ainda? O mapa abre no BAIRRO, não na loja. Desde que o buscador
  // passou a recusar ponto que não bate com o endereço, cai mais gente aqui — e
  // arrastar o pino uma quadra é outra conversa que arrastar do outro lado da
  // cidade. Mexe só na VISTA: o ponto continua não existindo até ela encostar.
  useEffect(() => {
    if (!bairroCentro || definido || interagiu.current) return
    const m = mapaPronto()
    if (!m) return
    m.setView([bairroCentro.lat, bairroCentro.lng], 15)
    pinRef.current?.setLatLng([bairroCentro.lat, bairroCentro.lng])
  }, [bairroCentro, definido])

  useEffect(() => {
    let cancelado = false
    async function init() {
      // Marca o lugar ANTES do await: o import é assíncrono e duas passadas
      // rápidas montariam dois mapas no mesmo div — dois tile layers, dois
      // rodapés do Leaflet e as peças fora do lugar.
      if (mapObj.current) return
      mapObj.current = 'montando'
      const L = (await import('leaflet')).default
      if (cancelado || !mapRef.current) { mapObj.current = null; return }
      const c = coord || { lat: Number(storeLat), lng: Number(storeLng) }
      // No mapa embutido do celular o arrasto do MAPA fica desligado: com ele
      // ligado o dedo que tentava rolar a página ficava preso arrastando o mapa.
      // O pino continua arrastável e o toque no mapa move o pino — pra
      // reposicionar o mapa inteiro tem o botão de ampliar.
      const travarPan = embutido && L.Browser.mobile
      const map = L.map(mapRef.current, {
        zoomControl: !embutido,
        dragging: !travarPan,
        scrollWheelZoom: !embutido,
        touchZoom: !travarPan,
      }).setView([c.lat, c.lng], 15)
      mapObj.current = map
      L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '© OpenStreetMap' }).addTo(map)
      if (storeLat && storeLng) {
        const lojaIcon = L.divIcon({ html: `<div style="width:32px;height:32px;background:#7c3aed;border-radius:50%;border:3px solid #fff;box-shadow:0 2px 8px rgba(0,0,0,.35);display:flex;align-items:center;justify-content:center;font-size:16px;">🏪</div>`, className: '', iconSize: [32, 32], iconAnchor: [16, 16] })
        L.marker([Number(storeLat), Number(storeLng)], { icon: lojaIcon, interactive: false }).addTo(map)
        if (raioKm) L.circle([Number(storeLat), Number(storeLng)], { radius: raioKm * 1000, color: '#7c3aed', weight: 1.5, fillColor: '#7c3aed', fillOpacity: 0.06 }).addTo(map)
      }
      const pinIcon = L.divIcon({ html: `<div style="width:34px;height:34px;background:#ef4444;border-radius:50% 50% 50% 0;transform:rotate(-45deg);border:3px solid #fff;box-shadow:0 3px 10px rgba(0,0,0,.4);"></div>`, className: '', iconSize: [34, 34], iconAnchor: [17, 32] })
      pinRef.current = L.marker([c.lat, c.lng], { icon: pinIcon, draggable: true }).addTo(map)
      pinRef.current.on('dragend', e => { marcarMexeu(); const { lat, lng } = e.target.getLatLng(); setCoord({ lat, lng }); setDefinido(true) })
      map.on('click', e => { marcarMexeu(); const { lat, lng } = e.latlng; pinRef.current.setLatLng([lat, lng]); setCoord({ lat, lng }); setDefinido(true) })

      // O Leaflet corta os quadradinhos pro tamanho que o div TINHA na hora de
      // montar. O modal abre com o tamanho ainda assentando, então sem isto o
      // mapa nasce desenhado pra outra medida e vaza pra fora da janela.
      const ajustar = () => { try { map.invalidateSize() } catch { /* já foi removido */ } }
      setTimeout(ajustar, 60)
      setTimeout(ajustar, 300)
      window.addEventListener('resize', ajustar)
      map.__ajustar = ajustar

      // Sem ponto ainda? Tenta achar pelo endereço digitado (CEP/rua) e já leva o
      // pino pra lá — assim ele nasce perto da casa, não parado na loja.
      // No embutido quem procura é o formulário (ele já geocodifica conforme a
      // pessoa digita); aqui só seguimos o ponto que ele achar.
      if (!embutido && !initial && endereco && (endereco.rua || endereco.cep)) {
        setGeoLoading(true)
        geocodeEndereco({ ...endereco, empresaId: empresaIdMapa }).then(g => {
          setGeoLoading(false)
          // Se o cliente já arrastou enquanto isto carregava, não desmancha o que ele fez.
          if (cancelado || !g || !mapObj.current || interagiu.current) return
          pinRef.current.setLatLng([g.lat, g.lng])
          mapObj.current.setView([g.lat, g.lng], 16)
          setCoord({ lat: g.lat, lng: g.lng })
          setDefinido(true)
        }).catch(() => setGeoLoading(false))
      }
    }
    init()
    return () => {
      cancelado = true
      const m = mapObj.current
      mapObj.current = null
      if (m && m !== 'montando') {
        if (m.__ajustar) window.removeEventListener('resize', m.__ajustar)
        m.remove()
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // ── Embutido: segue o ponto que o formulário achou pelo endereço digitado ──
  // Enquanto o cliente não põe o dedo no pino, ele acompanha o que o buscador
  // devolve a cada linha do endereço. Depois que a pessoa arrasta, o mapa é
  // dela: nada de buscador reescrevendo o acerto feito à mão.
  useEffect(() => {
    // Sem `interagiu` aqui de propósito: quem decide se o buscador pode mexer no
    // pino é o FORMULÁRIO (ele só manda ponto novo quando o pino não é manual).
    // Com a trava dupla, confirmar no mapa grande mudava o ponto de verdade e o
    // mapa pequeno continuava mostrando a distância antiga — duas telas, dois
    // números, e o cliente sem saber qual valia.
    if (!embutido || !initial) return
    if (coord && Math.abs(coord.lat - initial.lat) < 1e-7 && Math.abs(coord.lng - initial.lng) < 1e-7) return
    setCoord({ lat: initial.lat, lng: initial.lng })
    setDefinido(true)
    if (pinRef.current) pinRef.current.setLatLng([initial.lat, initial.lng])
    if (mapaPronto()) mapaPronto().setView([initial.lat, initial.lng], 16)
  }, [embutido, initial?.lat, initial?.lng]) // eslint-disable-line react-hooks/exhaustive-deps

  // O formulário derrubou o pino (mudou rua/número/bairro/cidade)? O mapa
  // solta o dele também. Sem isto o mapa ficava dono de uma coordenada que o
  // pedido não tinha mais — dois pinos diferentes, duas taxas diferentes, e a
  // que ia pro pedido era a invisível.
  useEffect(() => {
    if (!embutido || initial) return
    interagiu.current = false
    setMexeu(false)
    setDefinido(false)
    if (storeLat && storeLng) {
      const c = { lat: Number(storeLat), lng: Number(storeLng) }
      setCoord(c)
      if (pinRef.current) pinRef.current.setLatLng([c.lat, c.lng])
      if (mapaPronto()) mapaPronto().setView([c.lat, c.lng], 15)
    }
  }, [embutido, initial, storeLat, storeLng])

  // Embutido não tem botão "confirmar": cada arrasto já vale como escolha.
  useEffect(() => {
    if (!embutido || !coord || !definido) return
    onChange?.({ lat: coord.lat, lng: coord.lng, manual: interagiu.current, origem: origemGps.current ? 'gps' : 'dedo' })
  }, [embutido, coord, definido]) // eslint-disable-line react-hooks/exhaustive-deps

  // `auto` = foi o sistema que pediu ao abrir a tela, nao o dedo do cliente no
  // botao. A diferenca e so uma: o automatico nao reescreve o endereco digitado.
  function usarMinhaLocalizacao(auto = false) {
    if (!navigator.geolocation) return
    setLocLoading(true)
    navigator.geolocation.getCurrentPosition(
      pos => {
        // GPS automatico nunca passa por cima do endereco que a pessoa digitou. Com
        // a localizacao ja liberada ele responde na hora e GANHAVA da rua digitada,
        // ainda travando o pino como "marcado a mao": quem digitava uma rua longe
        // de onde estava via o pino cair em cima de si (teste de 22/10/2026).
        if (auto && (initialRef.current || String(enderecoRef.current?.rua ?? '').trim())) {
          setLocLoading(false)
          return
        }
        marcarMexeu(auto)
        const c = { lat: pos.coords.latitude, lng: pos.coords.longitude }
        setCoord(c); setLocLoading(false); setDefinido(true)
        if (pinRef.current) pinRef.current.setLatLng([c.lat, c.lng])
        if (mapaPronto()) mapaPronto().setView([c.lat, c.lng], 17)
      },
      () => setLocLoading(false),
      { enableHighAccuracy: true, timeout: 10000 }
    )
  }

  // PEDE A LOCALIZACAO SOZINHO, uma vez, quando o mapa aparece no celular.
  //
  // Quem nao toca no mapa fica com o chute do buscador de endereco — e esse
  // chute muda de um pedido pro outro (Marajo, 02/10: mesma rua, mesmo numero,
  // pino 2 km longe do pedido anterior). O GPS resolve com um toque em
  // "permitir", sem obrigar ninguem a arrastar nada.
  //
  // So no mapa embutido, so em tela de toque, so quando o cliente ainda nao tem
  // ponto salvo e so uma vez por sessao. Negou ou ignorou: segue como antes.
  useEffect(() => {
    if (!embutido || !autoLocalizar || initial || jaPediuLocal.current) return
    if (typeof window === 'undefined' || !navigator.geolocation) return
    if (!window.matchMedia?.('(pointer: coarse)')?.matches) return
    // Ja digitou a rua? Entao o ponto vem DELA. O botao "usar minha localizacao"
    // continua ali pra quem quiser.
    if (String(endereco?.rua ?? '').trim()) return
    jaPediuLocal.current = true
    usarMinhaLocalizacao(true)
  }, [embutido, autoLocalizar, initial]) // eslint-disable-line react-hooks/exhaustive-deps

  const reta = coord && storeLat ? haversineKm(coord.lat, coord.lng, Number(storeLat), Number(storeLng)) : null
  // Loja que cobra pela rua: o mapa mostra o km do caminho da moto, o mesmo do resumo.
  const pontoMapa = coord ? `${coord.lat},${coord.lng}` : null
  const [rotaMapa, setRotaMapa] = useState(null) // { para, km }
  useEffect(() => {
    if (!pelaRua || !pontoMapa || !definido || !storeLat) return
    if (rotaMapa?.para === pontoMapa) return
    let vivo = true
    const t = setTimeout(async () => {
      const km = await kmPelaRua({ empresaId: empresaIdMapa, origem: { lat: Number(storeLat), lng: Number(storeLng) }, destino: coord })
      if (vivo) setRotaMapa({ para: pontoMapa, km })
    }, 600)
    return () => { vivo = false; clearTimeout(t) }
  }, [pelaRua, pontoMapa, definido]) // eslint-disable-line react-hooks/exhaustive-deps
  const rotaMapaAtual = pelaRua && rotaMapa?.para === pontoMapa ? rotaMapa : null
  const calculandoRotaMapa = pelaRua && definido && !!pontoMapa && !rotaMapaAtual
  // `dist` é o km que o cliente LÊ (o da rua, quando há); `kmTabela` é o que
  // entra nas faixas (ver kmCobrado).
  const dist = reta == null ? null : pelaRua && rotaMapaAtual?.km != null ? Math.max(rotaMapaAtual.km, reta) : reta
  const kmTabela = reta == null ? null : pelaRua ? kmCobrado(rotaMapaAtual?.km, reta, fatorRua) : reta
  // O BAIRRO MANDA, igual ao resumo do pedido.
  //
  // Aqui só se calculava pelo km. Mas quando o bairro do cliente tem taxa fixa
  // cadastrada é ELA que o checkout cobra — e o mapa anunciava a faixa de km.
  // CDBom, 02/10: pino a 2,3 km (faixa = R$ 7,00) em Nossa Senhora da
  // Apresentação (bairro = R$ 6,00); o mapa dizia 7 e o resumo cobrava 6, na
  // mesma tela. Bairro bloqueado não mostra taxa nenhuma: ali não tem entrega.
  const taxaKm = kmTabela != null ? calcTaxaKm(taxas, kmTabela) : null
  const taxa = bairroBloqueado ? null : (taxaBairro != null ? Number(taxaBairro) : taxaKm)
  const foraRaio = reta != null && raioKm && reta > Number(raioKm)
  // Pino caiu longe do bairro digitado? (protege contra geocode/GPS errado que
  // infla a taxa). 3,5 km é folgado pra não reclamar de bairro grande.
  const distBairro = coord && bairroCentro ? haversineKm(coord.lat, coord.lng, bairroCentro.lat, bairroCentro.lng) : null
  const pinLongeDoBairro = definido && distBairro != null && distBairro > 3.5
  // Pode confirmar? Precisa de ponto definido — e, pra quem está reconfirmando,
  // o ponto tem que ter saído do dedo dele, não do buscador.
  const liberado = !!coord && definido && (!exigeManual || mexeu)

  const linhaDistancia = geoLoading ? 'Procurando o endereço…'
    : !definido ? '👆 Arraste o pino até sua casa'
    : calculandoRotaMapa && taxaBairro == null ? '⏳ Calculando o caminho da moto…'
    : dist != null ? <>📏 {dist.toFixed(1)} km{pelaRua && rotaMapaAtual?.km != null ? ' pela rua' : ''}{bairroBloqueado ? '' : <> · <strong style={{ color: '#34d399' }}>Taxa {taxa != null ? `R$ ${fmt(taxa)}` : '—'}</strong></>}{foraRaio ? ' · ⚠️ fora do raio' : ''}</>
    : 'Arraste o pino até sua casa'

  const avisoBairro = pinLongeDoBairro && (
    <div style={{ fontSize: 12.5, lineHeight: 1.5, color: '#fbbf24', background: 'rgba(251,191,36,.12)', border: '1px solid rgba(251,191,36,.4)', borderRadius: 8, padding: '9px 11px' }}>
      ⚠️ Esse ponto está a <strong>{distBairro?.toFixed(1)} km</strong> do bairro <strong>{endereco?.bairro}</strong> que você informou. Confira se o pino está mesmo na sua casa — se estiver no lugar errado, a taxa de entrega sai errada.
    </div>
  )

  if (embutido) {
    // `position: relative` + `zIndex: 0` no quadro abaixo prendem o Leaflet aqui
    // dentro. Ele desenha as camadas dele em z-index 400 e os controles em 1000,
    // soltos no documento — sem esta caixa, o mapa embutido subia POR CIMA do
    // modal do "Ampliar" e os dois mapas ficavam um sobre o outro.
    return (
      <div style={{ border: `1.5px solid ${mexeu ? '#16a34a' : 'var(--border,#2a2a3a)'}`, borderRadius: 12, overflow: 'hidden', background: 'var(--surface,#16161f)', position: 'relative', zIndex: 0 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, padding: '10px 12px' }}>
          <strong style={{ fontSize: 13.5, color: 'var(--text,#fff)' }}>📍 Onde o entregador vai chegar</strong>
          <button type="button" onClick={onAmpliar}
            style={{ padding: '6px 10px', borderRadius: 8, border: '1px solid #7c3aed', background: 'rgba(124,58,237,.12)', color: '#a78bfa', fontWeight: 700, fontSize: 12, cursor: 'pointer', whiteSpace: 'nowrap' }}>
            ⛶ Ampliar
          </button>
        </div>
        <div ref={mapRef} style={{ width: '100%', height: 220 }} />
        <div style={{ padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: 8 }}>
          <p style={{ margin: 0, fontSize: 12.5, lineHeight: 1.45, color: 'var(--text-muted,#9aa)' }}>
            Confira se o pino está na sua casa. Está no lugar errado? <strong style={{ color: 'var(--text,#fff)' }}>Arraste ele</strong> ou toque no ponto certo.
          </p>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
            <button type="button" onClick={usarMinhaLocalizacao}
              style={{ padding: '8px 12px', borderRadius: 9, border: '1.5px solid #7c3aed', background: 'rgba(124,58,237,.12)', color: '#a78bfa', fontWeight: 700, fontSize: 12.5, cursor: 'pointer' }}>
              {locLoading ? 'Localizando…' : '🎯 Usar minha localização'}
            </button>
            <div style={{ fontSize: 13, color: foraRaio ? '#f87171' : 'var(--text,#fff)', fontWeight: 600 }}>{linhaDistancia}</div>
          </div>
          {avisoBairro}
          {exigeManual && !mexeu && (
            <div style={{ fontSize: 12.5, lineHeight: 1.5, color: '#a78bfa', background: 'rgba(124,58,237,.12)', border: '1px solid rgba(124,58,237,.4)', borderRadius: 8, padding: '9px 11px' }}>
              📍 <strong>Arraste o pino até a sua casa.</strong> O ponto que o mapa achou sozinho já errou o seu endereço antes — por isso precisamos que você aponte.
            </div>
          )}
        </div>
      </div>
    )
  }

  return (
    <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,.6)', zIndex: 1500, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 12 }} onClick={forcado ? undefined : onClose}>
      <div style={{ width: '100%', maxWidth: 560, background: 'var(--surface,#16161f)', borderRadius: 16, overflow: 'hidden', display: 'flex', flexDirection: 'column', maxHeight: '92vh' }} onClick={e => e.stopPropagation()}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '13px 16px', borderBottom: '1px solid var(--border,#2a2a3a)' }}>
          <strong style={{ fontSize: 15, color: 'var(--text,#fff)' }}>📍 Marque o ponto exato da entrega</strong>
          {/* Aberto na marra: sem ✕ e sem fechar clicando fora — a saída é o
              botão de salvar lá embaixo. Quem fechava sem olhar era justamente
              quem deixava o pino no chute do buscador. */}
          {!forcado && (
            <button type="button" onClick={onClose} style={{ background: 'none', border: 'none', color: 'var(--text-muted,#9aa)', fontSize: 20, cursor: 'pointer', lineHeight: 1 }}>✕</button>
          )}
        </div>
        {forcado && (
          <div style={{ padding: '11px 16px', background: 'rgba(234,179,8,.14)', borderBottom: '1px solid rgba(234,179,8,.35)', fontSize: 13.5, lineHeight: 1.5, color: '#fde68a' }}>
            👉 <strong>Confira se o pino está no lugar certo</strong> — é por ele que o motoboy vai. Arraste até a porta da sua casa e toque em <strong>Salvar o pino</strong>.
          </div>
        )}
        {/* `flex` + `minHeight` pequenos: o modal tem teto de 92vh e embaixo do
            mapa ainda vêm botão, distância e avisos. Com altura fixa de 58vh a
            soma passava do teto, o `overflow: hidden` do modal cortava o mapa
            no meio e o rodapé do Leaflet aparecia fora do lugar. */}
        <div ref={mapRef} style={{ width: '100%', height: '58vh', minHeight: 220, flex: '1 1 auto' }} />
        <div style={{ padding: '12px 16px', borderTop: '1px solid var(--border,#2a2a3a)', display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
            <button type="button" onClick={usarMinhaLocalizacao} style={{ padding: '9px 14px', borderRadius: 10, border: '1.5px solid #7c3aed', background: 'rgba(124,58,237,.12)', color: '#a78bfa', fontWeight: 700, fontSize: 13.5, cursor: 'pointer' }}>
              {locLoading ? 'Localizando…' : '🎯 Usar minha localização'}
            </button>
            <div style={{ fontSize: 14, color: foraRaio ? '#f87171' : 'var(--text,#fff)', fontWeight: 600 }}>{linhaDistancia}</div>
          </div>
          {avisoBairro}
          {/* Sem local definido = pino ainda parado na loja. Bloqueia pra não
              gravar o endereço da loja no lugar do endereço do cliente.
              `exigeManual` é o cliente marcado pra reconfirmar: pra ele o pino
              do buscador não serve, tem que apontar a casa com o dedo. */}
          {exigeManual && !mexeu && (
            <div style={{ fontSize: 12.5, lineHeight: 1.5, color: '#a78bfa', background: 'rgba(124,58,237,.12)', border: '1px solid rgba(124,58,237,.4)', borderRadius: 8, padding: '9px 11px' }}>
              📍 <strong>Arraste o pino até a sua casa.</strong> O ponto que o mapa achou sozinho já errou o seu endereço antes — por isso precisamos que você aponte.
            </div>
          )}
          <button type="button" onClick={() => liberado && onConfirm({ lat: coord.lat, lng: coord.lng, dist, taxa, manual: interagiu.current })} disabled={!liberado}
            style={{ width: '100%', padding: '13px', borderRadius: 12, border: 'none', background: liberado ? '#7c3aed' : '#4b3a7a', color: '#fff', fontWeight: 800, fontSize: 15, cursor: liberado ? 'pointer' : 'not-allowed' }}>
            {!definido ? 'Arraste o pino até sua casa'
              : (exigeManual && !mexeu) ? 'Arraste o pino até sua casa'
              : forcado ? 'Salvar o pino'
              : 'Confirmar este local'}
          </button>
          {/* Saída de emergência. Mapa que não carrega (Leaflet travado, internet
              ruim) deixaria o cliente preso numa tela sem botão válido — e
              pedido perdido é pior que pino torto. Só aparece depois de 12s. */}
          {forcado && demorou && !liberado && (
            <button type="button" onClick={onClose} style={{ background: 'none', border: 'none', color: 'var(--text-muted,#9aa)', fontSize: 12.5, textDecoration: 'underline', cursor: 'pointer', padding: 0 }}>
              O mapa não carregou — continuar sem marcar
            </button>
          )}
        </div>
      </div>
    </div>
  )
}

const INITIAL_FORM = {
  nome: '',
  telefone: '',
  email: '',
  cep: '',
  rua: '',
  numero: '',
  complemento: '',
  estado: '',
  cidade: '',
  bairro: '',
  pagamento: 'dinheiro',
  troco: '',
  observacoes: '',
}

export default function DeliveryCheckout() {
  const location = useLocation()
  const navigate = useNavigate()
  const state = location.state

  // Rascunho salvo no navegador — se o cliente sair e voltar, não perde o que
  // digitou (e lembra os dados na próxima compra). Chave global (é o dado do
  // próprio cliente, serve pra qualquer loja).
  const [form, setForm]         = useState(() => {
    try {
      const d = JSON.parse(localStorage.getItem('fwc_checkout_draft') || 'null')
      return d?.form ? { ...INITIAL_FORM, ...d.form } : INITIAL_FORM
    } catch { return INITIAL_FORM }
  })
  const [tipo, setTipo]         = useState(() => {
    try {
      const d = JSON.parse(localStorage.getItem('fwc_checkout_draft') || 'null')
      return d?.tipo ?? 'entrega'
    } catch { return 'entrega' }
  }) // 'entrega' | 'retirada'
  const [lojaEndereco, setLojaEndereco] = useState(null)
  const [errors, setErrors]     = useState({})
  const [enviando, setEnviando] = useState(false)
  // CPF/CNPJ na nota (mig 0480): só aparece em loja que emite NFC-e.
  const [emiteNota, setEmiteNota] = useState(false)
  const [querNota, setQuerNota]   = useState(false)
  const [documento, setDocumento] = useState('')
  useEffect(() => {
    if (!state?.empresaId) return
    supabase.rpc('loja_emite_nota', { p_empresa: state.empresaId })
      .then(({ data }) => setEmiteNota(data === true))
  }, [state?.empresaId])
  const documentoNota = emiteNota && querNota ? documento.replace(/\D/g, '') : ''
  // Trava síncrona do envio. O `enviando` só liga depois de uma consulta
  // (itensForaDoHorario), e o navegador do Instagram chegou a disparar o submit
  // duas vezes no mesmo toque: os dois passavam e o pedido entrava em dobro
  // (Zebu #14/#15, 23/10, 3 ms de diferença).
  const enviandoRef = useRef(false)
  // Pagar com duas formas (mig 0274): a 1ª é form.pagamento, a 2ª fica com o resto.
  const [dividir, setDividir] = useState(false)
  const [forma2, setForma2]   = useState('')
  const [valor1, setValor1]   = useState('')
  const [erroGlobal, setErroGlobal] = useState(null)
  // Celular: o formulário é fatiado em passos (0 dados, 1 entrega, 2 pagamento, 3 resumo).
  // No PC os passos não existem — o CSS só esconde no mobile.
  const [passo, setPasso]           = useState(0)
  const [cidades, setCidades]       = useState([])
  // A lista do IBGE não veio: o campo vira texto livre em vez de virar parede.
  const [cidadeLivre, setCidadeLivre] = useState(false)
  const [loadingCidades, setLoadingCidades] = useState(false)
  const [buscandoCep, setBuscandoCep] = useState(false)
  const [erroCep, setErroCep]     = useState(null)
  // Busca de RUA pelo nome (ViaCEP ao contrário: UF + cidade + rua devolve os
  // endereços com CEP). É a porta de entrada agora — cliente que não sabe o CEP
  // travava logo na primeira linha do formulário e ia embora.
  const [ruaSugestoes, setRuaSugestoes] = useState([])
  const [ruaBuscando, setRuaBuscando] = useState(false)
  const [ruaAberta, setRuaAberta] = useState(false)
  // Procurou e não achou. A busca de rua roda numa cidade só — a que o cliente
  // escolheu ou, enquanto ele não escolhe, a da LOJA. Quem mora na cidade
  // vizinha digitava a rua certa e não via a rua dele na lista, sem nenhuma
  // explicação: uma cliente da CDBom (São Gonçalo) procurou a rua dela, que é
  // em Natal, e ficou presa aí. Guardar o "não achei" é o que deixa a tela
  // dizer isso em voz alta, e oferecer as duas saídas.
  const [ruaNaoAchou, setRuaNaoAchou] = useState(false)
  // Cidades em que a loja JÁ entregou (mig 0241). Loja de divisa atende as
  // duas: a CDBom fica em São Gonçalo do Amarante e metade da freguesia é de
  // Natal. Sem isto a busca de rua olhava só a cidade da loja.
  const [cidadesLoja, setCidadesLoja] = useState([])
  // O que o ViaCEP devolveu pro último CEP válido — pra avisar se a rua/bairro
  // digitados não baterem (caso do endereço trocado na mão).
  const [cepInfo, setCepInfo] = useState(null) // { cep, rua, bairro }
  const [userId, setUserId]         = useState(null)
  const [reconhecido, setReconhecido] = useState(false) // cadastro achado pelo telefone
  // Nome do dono do cadastro achado pelo telefone. Link copiado de outra
  // conversa (?t= da Célia mandado pra Joyce, CDBom 19/09/2026) abria o checkout
  // com o número de outra pessoa: a Joyce trocou nome e endereço, o pedido saiu
  // no telefone da Célia, o aviso foi pra ela e o cadastro dela virou o da
  // Joyce. Nome diferente do dono = pergunta se o WhatsApp é mesmo dele.
  const [nomeCadastro, setNomeCadastro] = useState(null)
  const [telDuvida, setTelDuvida] = useState(false)
  const telConfirmadoRef = useRef(false)
  // O telefone que está na tela veio PRONTO no link (?t=) e a pessoa não digitou nada.
  const [telDuvidaLink, setTelDuvidaLink] = useState(false)
  const enderecoCadastroRef = useRef(null)
  const [reconfirmar, setReconfirmar] = useState(false) // só a minoria com endereço errado: obriga remarcar o pino uma vez
  // POR QUE reconfirmar (mig 0394). 'bairro' = o mapa achou a rua em outro
  // bairro. Sem o motivo o recado era generico e o cliente arrumava o pino
  // mas deixava o bairro errado no cadastro — que e o que perde o entregador.
  const [motivoReconfirmar, setMotivoReconfirmar] = useState(null)
  const [coordCliente, setCoordCliente] = useState(null) // {lat,lng} do ponto de entrega
  // Km pela rua do ponto atual (só loja com taxa_pela_rua). `para` diz de qual
  // ponto é: pino que andou não usa o km do ponto anterior.
  const [rotaCliente, setRotaCliente] = useState(null) // { para: 'lat,lng', km }
  const [mapaAberto, setMapaAberto]     = useState(false)
  const pinManualRef = useRef(false) // true quando o cliente marcou no mapa (não sobrescreve com geocode)
  const reverseTimer = useRef(null)  // espera o dedo parar antes de perguntar a rua do pino
  // Espelho do formulário pra ler DE FORA do render (o reverse do pino roda
  // 900ms depois, num timeout).
  const formRef = useRef(null)
  useEffect(() => { formRef.current = form })
  // De qual PONTO veio o endereço que está escrito agora. É a régua pra saber
  // se o pino andou de verdade ou se foi só um ajuste fino.
  const pontoEnderecoRef = useRef(null)
  const [enderecoDoPino, setEnderecoDoPino] = useState(null) // { rua, bairro } que o pino trouxe

  // Taxa que está na tela do cliente, pro registro do funil. É ref porque o
  // efeito que anota o contato roda aqui em cima e a taxa só é calculada lá
  // embaixo (depois do `return` de sacola vazia, onde não cabe outro hook).
  const taxaFunilRef = useRef(null)
  // Pino que o cliente já apontou em pedido anterior, vindo do cadastro dele.
  // {lat, lng, ref} — `ref` é o endereço a que ele pertence (mig 0160).
  const [pinSalvo, setPinSalvo] = useState(null)

  // Salva o rascunho a cada mudança (sobrevive a sair/voltar da tela).
  useEffect(() => {
    try { localStorage.setItem('fwc_checkout_draft', JSON.stringify({ form, tipo })) } catch { /* ignore */ }
  }, [form, tipo])

  useEffect(() => {
    async function loadPerfil() {
      const { data: { user } } = await supabase.auth.getUser()
      if (!user) return
      setUserId(user.id)
      const [{ data: cliente }, { data: profile }] = await Promise.all([
        supabase.from('clientes')
          .select('nome, telefone, cep, endereco, numero, complemento, bairro, cidade')
          .eq('user_id', user.id)
          .maybeSingle(),
        supabase.from('profiles')
          .select('nome, telefone')
          .eq('id', user.id)
          .maybeSingle(),
      ])
      const d = cliente ?? profile
      const endLocal = getEnderecoAtivo()
      if (d || endLocal) {
        setForm(prev => ({
          ...prev,
          nome:        d?.nome        || prev.nome,
          telefone:    d?.telefone    ? fmtTelefone(d.telefone) : prev.telefone,
          cep:         d?.cep         || endLocal?.cep         || prev.cep,
          rua:         d?.endereco    || endLocal?.endereco    || prev.rua,
          numero:      d?.numero      || endLocal?.numero      || prev.numero,
          complemento: d?.complemento || endLocal?.complemento || prev.complemento,
          bairro:      d?.bairro      || endLocal?.bairro      || prev.bairro,
          cidade:      d?.cidade      || endLocal?.cidade      || prev.cidade,
        }))
      }
    }
    loadPerfil()
  }, [])

  // Degrau 3 do funil: chegou na tela de endereço/pagamento. Quem para aqui
  // montou a sacola e desistiu na hora de se identificar ou de ver o frete —
  // é outro problema, e outra conversa com o lojista.
  //
  // Efeito próprio, e não junto com o de baixo, pra marcar UMA vez ao entrar:
  // o valor da sacola não pode fazer isso disparar de novo.
  useEffect(() => {
    if (state?.empresaId) marcarEtapa(state.empresaId, 'endereco', state?.subtotal ?? null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state?.empresaId])

  // Telefone que veio no link do WhatsApp: preenche o campo e deixa o
  // reconhecimento (buscar_cliente_loja) fazer o resto — nome, endereço e o
  // pino que ele já apontou. É o que faz o link da resposta automática valer a
  // pena: ele abre com tudo pronto em vez de um formulário em branco.
  const telefoneDoLinkRef = useRef(false)
  useEffect(() => {
    if (telefoneDoLinkRef.current) return
    const tel = String(state?.telefone ?? '').replace(/\D/g, '')
    if (tel.length < 10) return
    // O telefone do link MANDA sobre o cliente lembrado no aparelho: quem clicou
    // veio do WhatsApp dele, e o celular pode ter o cadastro de outra pessoa da
    // casa salvo de um pedido anterior.
    if (form.telefone.replace(/\D/g, '') === tel) { telefoneDoLinkRef.current = true; return }
    telefoneDoLinkRef.current = true
    setForm(prev => ({ ...prev, telefone: fmtTelefone(tel) }))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state?.telefone, form.telefone])

  // Nome, telefone, CEP e TAXA de quem CHEGOU no cadastro — inclusive de quem
  // não termina. É o que diz se as cinco visitas que travaram no endereço são
  // cinco pessoas ou uma tentando cinco vezes, se elas moram fora do raio e —
  // com a taxa — se o que assustou foi o frete: sacola de R$ 14 com R$ 10 de
  // entrega é outra conversa.
  //
  // Espera 2s parado pra não mandar uma letra por vez enquanto ele digita.
  useEffect(() => {
    if (!state?.empresaId) return
    const nome = form.nome?.trim()
    const telefone = form.telefone?.replace(/\D/g, '')
    const cep = form.cep?.replace(/\D/g, '')
    // Telefone e CEP só valem inteiros: meio telefone não serve pra ninguém.
    const t = setTimeout(() => anotarContato(state.empresaId, {
      nome: nome && nome.length >= 2 ? nome : null,
      telefone: telefone && telefone.length >= 10 ? telefone : null,
      cep: cep && cep.length === 8 ? cep : null,
      taxa: taxaFunilRef.current,
    }), 2000)
    return () => clearTimeout(t)
    // bairro/pino/tipo entram nas dependências porque são eles que mudam a taxa.
  }, [state?.empresaId, form.nome, form.telefone, form.cep, form.bairro, tipo, coordCliente, lojaEndereco])

  // Endereço da loja — mostrado quando o cliente escolhe Retirada
  useEffect(() => {
    if (!state?.empresaId) return
    supabase.from('empresas')
      .select('endereco, numero, telefone_contato, bairro, cidade, estado, latitude, longitude, delivery_ativo, delivery_fechado_por, taxas_entrega_km, taxas_entrega_bairro, raio_entrega_km, pedido_minimo, aceita_retirada, aceita_entrega, formas_pagamento, chave_pix, pix_nome, horarios_funcionamento, feriados_fecha, agendamento_ativo, agendamento_dias, agendamento_antecedencia_min, agendamento_faixas, encomenda_ativa, encomenda_antecedencia_dias, encomenda_entrada_pct, encomenda_horas, repasse_credito_pct, repasse_debito_pct, repasse_cartao_pct, taxa_pela_rua, fator_rua, frete_desconto_min, frete_desconto_valor, frete_desconto_km')
      .eq('id', state.empresaId)
      .maybeSingle()
      .then(({ data }) => setLojaEndereco(data ?? null))
  }, [state?.empresaId])

  // ── Pedido agendado (mig 0222) ───────────────────────────────
  // Dia e hora saem da MESMA regra que diz se a loja está aberta: grade da
  // semana + feriado + dia marcado na mão. Sem isso o cliente agendaria pra uma
  // segunda-feira que a loja não abre.
  const [excecoes, setExcecoes] = useState({})
  const [quando, setQuando] = useState('agora')   // 'agora' | 'agendado'
  const [agDia, setAgDia] = useState('')
  const [agHora, setAgHora] = useState('')       // começo da janela ('HH:MM')
  // Relógio de meio em meio minuto. Fica aqui em cima porque tudo que é de
  // horário depende dele — e dependência de efeito é lida no render: declarado
  // depois, o checkout abria em branco com "Cannot access before initialization".
  const [tiqueRelogio, setTiqueRelogio] = useState(0)
  useEffect(() => {
    const id = setInterval(() => setTiqueRelogio(t => t + 1), 30000)
    return () => clearInterval(id)
  }, [])

  // Vagas por dia/janela, vindas da RPC agendamento_vagas (mig 0225).
  const [vagas, setVagas] = useState({})

  useEffect(() => {
    if (!state?.empresaId) return
    let vivo = true
    carregarExcecoes(supabase, state.empresaId).then(e => { if (vivo) setExcecoes(e) })
    return () => { vivo = false }
  }, [state?.empresaId])

  // Quantas vagas sobraram em cada janela dos próximos dias. Vem por RPC: o
  // visitante anônimo não pode ler a tabela de pedidos, e aqui ele recebe só a
  // contagem. Recarrega ao abrir e a cada tique do relógio (alguém pode ter
  // fechado um pedido enquanto ele preenchia o endereço).
  useEffect(() => {
    if (!state?.empresaId || !lojaEndereco?.agendamento_ativo) return
    const nDias = Math.max(0, Number(lojaEndereco?.agendamento_dias ?? 2))
    const hoje = new Date()
    let vivo = true
    ;(async () => {
      const acc = {}
      for (let i = 0; i <= nDias; i++) {
        const d = new Date(hoje.getFullYear(), hoje.getMonth(), hoje.getDate() + i)
        const ymd = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
        const { data } = await supabase.rpc('agendamento_vagas', { p_empresa: state.empresaId, p_data: ymd })
        acc[ymd] = Object.fromEntries((data ?? []).map(r => [r.inicio, { usados: r.usados, limite: r.limite }]))
      }
      if (vivo) setVagas(acc)
    })()
    return () => { vivo = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state?.empresaId, lojaEndereco?.agendamento_ativo, lojaEndereco?.agendamento_dias, tiqueRelogio])

  const agendaLigada = !!lojaEndereco?.agendamento_ativo

  // A loja está aberta AGORA — recalculado de meio em meio minuto, aqui dentro.
  //
  // Antes valia só o que a vitrine tinha dito quando o cliente clicou em
  // finalizar. Quem abriu o cardápio 11h50 e demorou pra fechar o pedido
  // passava reto: o pedido #1003 da CD Bom entrou 12h02 com a loja fechada
  // desde meio-dia (02/09/2026).
  const lojaAbertaAgora = useMemo(() => {
    // Config ainda não chegou: vale o que a vitrine disse (não dá pra travar
    // ninguém por causa de uma consulta lenta).
    if (!lojaEndereco) return state?.lojaAberta !== false
    // Fechado com motivo "horario" foi o painel no fim do expediente: quem manda
    // é a grade daqui pra frente. Pausa na MÃO continua fechando tudo.
    if (lojaEndereco.delivery_ativo === false && lojaEndereco.delivery_fechado_por !== 'horario') return false
    return abertaAgora({
      grade: lojaEndereco.horarios_funcionamento,
      excecoes,
      fechaFeriado: !!lojaEndereco.feriados_fecha,
    })
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lojaEndereco, excecoes, tiqueRelogio, state?.lojaAberta])
  const lojaEstavaAberta = lojaAbertaAgora
  const diasAgenda = useMemo(() => (
    agendaLigada
      ? diasParaAgendar({
          grade: lojaEndereco?.horarios_funcionamento,
          excecoes,
          fechaFeriado: !!lojaEndereco?.feriados_fecha,
          dias: Number(lojaEndereco?.agendamento_dias ?? 2),
          antecedencia: Number(lojaEndereco?.agendamento_antecedencia_min ?? 60),
          faixas: lojaEndereco?.agendamento_faixas,
          vagas,
        })
      : []
    // eslint-disable-next-line react-hooks/exhaustive-deps
  ), [agendaLigada, lojaEndereco, excecoes, vagas, tiqueRelogio])

  // Loja fechada só tem um caminho: agendar. Já deixa o primeiro horário livre
  // escolhido — a maioria quer o mais cedo possível.
  useEffect(() => {
    if (!agendaLigada) { setQuando('agora'); return }
    if (!lojaEstavaAberta) setQuando('agendado')
  }, [agendaLigada, lojaEstavaAberta])

  // Já deixa escolhida a primeira janela LIVRE — a maioria quer o quanto antes,
  // e cair numa esgotada só pra descobrir no fim seria armadilha.
  useEffect(() => {
    if (quando !== 'agendado' || !diasAgenda.length) return
    const dia = diasAgenda.find(d => d.ymd === agDia) ?? diasAgenda[0]
    const livre = dia.faixas.find(f => !f.cheia) ?? dia.faixas[0]
    if (dia.ymd !== agDia) { setAgDia(dia.ymd); setAgHora(livre?.i ?? ''); return }
    const atual = dia.faixas.find(f => f.i === agHora)
    if (!atual || atual.cheia) setAgHora(livre?.i ?? '')
  }, [quando, diasAgenda, agDia, agHora])

  const faixasDoDia = diasAgenda.find(d => d.ymd === agDia)?.faixas ?? []
  const faixaEscolhida = faixasDoDia.find(f => f.i === agHora && !f.cheia) ?? null
  // ── Encomenda (mig 0452) ─────────────────────────────────────
  // Sacola só de bolo/doce/kit: em vez de hora, o cliente escolhe o DIA num
  // calendário (a dona libera os dias e fixa quantas encomendas cabem em cada
  // um). Loja sem a chave ligada nunca entra aqui: `encomenda` fica falso.
  const encomenda = !!state?.encomenda && !!lojaEndereco?.encomenda_ativa
  const antecedenciaEnc = Number(lojaEndereco?.encomenda_antecedencia_dias ?? 3)
  const entradaPct = Math.min(100, Math.max(0, Number(lojaEndereco?.encomenda_entrada_pct ?? 50)))
  const [encDia, setEncDia] = useState('')
  const [encAgenda, setEncAgenda] = useState({})   // 'YYYY-MM-DD' -> { liberado, limite, usados }
  const [recadoBolo, setRecadoBolo] = useState('')
  // Horas que a loja marcou em /encomendas (mig 0468). Vazio = só pede o dia.
  const horasEnc = [...(lojaEndereco?.encomenda_horas ?? [])].map(Number).sort((a, b) => a - b)
  const [encHora, setEncHora] = useState(null)
  const horaEncTxt = (h) => `${String(h).padStart(2, '0')}:00`
  const horaEncOk = encHora != null && horasEnc.includes(encHora)

  // Dias e vagas, pela RPC (o visitante anônimo não lê pedidos; recebe só a contagem).
  useEffect(() => {
    if (!encomenda || !state?.empresaId) return
    let vivo = true
    const hoje = hojeBR()
    const [a, m, d] = hoje.split('-').map(Number)
    const fim = new Date(a, m - 1, d + 200)
    const ate = `${fim.getFullYear()}-${String(fim.getMonth() + 1).padStart(2, '0')}-${String(fim.getDate()).padStart(2, '0')}`
    supabase.rpc('encomenda_agenda', { p_empresa: state.empresaId, p_de: hoje, p_ate: ate })
      .then(({ data }) => {
        if (!vivo) return
        setEncAgenda(Object.fromEntries((data ?? []).map(r => [r.dia, r])))
      })
    return () => { vivo = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [encomenda, state?.empresaId, tiqueRelogio])

  // Primeiro dia que pode ser escolhido (hoje + antecedência da loja).
  const primeiroDiaEnc = (() => {
    const [a, m, d] = hojeBR().split('-').map(Number)
    const dt = new Date(a, m - 1, d + antecedenciaEnc)
    return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`
  })()
  const infoDiaEnc = (ymd) => {
    if (ymd < primeiroDiaEnc) return { estado: 'passado' }
    const r = encAgenda[ymd]
    if (!r || !r.liberado) return { estado: 'fechado' }
    const lim = Number(r.limite) || 0
    if (lim > 0 && Number(r.usados) >= lim) return { estado: 'lotado' }
    return { estado: 'livre', sub: lim > 0 ? `${lim - Number(r.usados)} vaga${lim - Number(r.usados) === 1 ? '' : 's'}` : '' }
  }
  const diaEncLivre = (ymd) => infoDiaEnc(ymd).estado === 'livre'
  // O dia escolhido lotou/fechou enquanto o cliente preenchia: desmarca.
  useEffect(() => {
    if (encDia && Object.keys(encAgenda).length && !diaEncLivre(encDia)) setEncDia('')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [encAgenda])

  const agendadoPara = encomenda
    ? (encDia && (!horasEnc.length || horaEncOk)
        ? paraISO(encDia, horasEnc.length ? horaEncTxt(encHora) : '08:00')
        : null)
    : ((quando === 'agendado' && agDia && faixaEscolhida) ? paraISO(agDia, faixaEscolhida.i) : null)
  const agendadoAte = encomenda
    ? null
    : ((quando === 'agendado' && agDia && faixaEscolhida) ? paraISO(agDia, faixaEscolhida.f) : null)

  // A loja pode desligar "Retirar na loja" nas configurações (Raio de entrega).
  // Enquanto os dados não chegaram, deixa aparecer — assim o botão não pisca
  // pra quem tem retirada ligada, que é a maioria.
  const permiteRetirada = lojaEndereco ? lojaEndereco.aceita_retirada !== false : true
  // Bar que so atende no balcao: desliga a entrega e o cardapio online passa
  // a oferecer so retirada. Nao mexe em WhatsApp, balcao, mesas nem iFood.
  const permiteEntrega  = lojaEndereco ? lojaEndereco.aceita_entrega  !== false : true

  // Formas de pagamento ligadas pela loja (Minha Loja → Pagamento).
  const formasLoja = formasAtivas(lojaEndereco)
  // Se a loja desligou a forma que estava escolhida (ou salva no rascunho),
  // troca pela primeira ativa — senão o cliente fecharia com um meio recusado.
  useEffect(() => {
    if (!lojaEndereco) return
    if (!formasLoja.includes(form.pagamento)) set('pagamento', formasLoja[0])
  }, [lojaEndereco, form.pagamento]) // eslint-disable-line react-hooks/exhaustive-deps
  // Dividindo e escolheu em cima a mesma forma do "resto": o resto troca pra outra.
  useEffect(() => {
    if (dividir && (!forma2 || forma2 === form.pagamento || !formasLoja.includes(forma2))) {
      setForma2(formasLoja.find(f => f !== form.pagamento) ?? '')
    }
  }, [dividir, form.pagamento, forma2, lojaEndereco]) // eslint-disable-line react-hooks/exhaustive-deps

  // Se a loja desligou a retirada e o cliente tinha um rascunho salvo com ela
  // escolhida, volta pra entrega — senão ele fecharia um pedido inválido.
  useEffect(() => {
    if (!permiteRetirada && tipo === 'retirada') setTipo('entrega')
    // E o contrário: loja que não entrega força a retirada, senão o cliente
    // chegaria no fim com um pedido de entrega que a loja não faz.
    if (!permiteEntrega && tipo === 'entrega') setTipo('retirada')
  }, [permiteRetirada, permiteEntrega, tipo])

  // Opção A — pré-preenche com o cliente lembrado neste aparelho
  useEffect(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(LS_CLIENTE) || 'null')
      if (saved && typeof saved === 'object') {
        setForm(prev => ({
          ...prev,
          nome:        prev.nome        || saved.nome        || '',
          telefone:    prev.telefone    || (saved.telefone ? fmtTelefone(saved.telefone) : ''),
          email:       prev.email       || saved.email       || '',
          cep:         prev.cep         || saved.cep         || '',
          rua:         prev.rua         || saved.rua         || '',
          numero:      prev.numero      || saved.numero      || '',
          complemento: prev.complemento || saved.complemento || '',
          estado:      prev.estado      || saved.estado      || '',
          cidade:      prev.cidade      || saved.cidade      || '',
          bairro:      prev.bairro      || saved.bairro      || '',
        }))
        if (saved.estado) carregarCidades(saved.estado, saved.cidade)
      }
    } catch { /* ignora */ }
  }, [])

  // Crédito da loja pelo telefone (mig 0178). Mesma deixa do reconhecimento
  // abaixo: assim que o telefone fica completo, pergunta quanto ele tem.
  // Mesmo tema que o catálogo grava. Sem isto o cliente escolhia claro na
  // vitrine, ia pagar e a tela virava preta — com o nome do produto escuro
  // sobre escuro, ilegível.
  const tema = (() => {
    try { return localStorage.getItem('dloja-tema') || 'claro' } catch { return 'claro' }
  })()

  const [saldoCashback, setSaldoCashback] = useState(0)
  const [usarCashback, setUsarCashback]   = useState(true)
  useEffect(() => {
    const empId = state?.empresaId
    const tel = form.telefone.replace(/\D/g, '')
    if (!empId || tel.length < 10) { setSaldoCashback(0); return }
    const t = setTimeout(async () => {
      const { data } = await supabase.rpc('cashback_por_telefone', {
        p_empresa_id: empId, p_telefone: tel,
      })
      setSaldoCashback(Number(data ?? 0))
    }, 700)
    return () => clearTimeout(t)
  }, [form.telefone, state])

  // Reconhece o cliente pelo telefone (recuperar em outro aparelho, sem senha)
  const reconhecidoRef = useRef(false)
  useEffect(() => {
    const empId = state?.empresaId
    const tel = form.telefone.replace(/\D/g, '')
    if (!empId || tel.length < 10 || reconhecidoRef.current) return
    const t = setTimeout(async () => {
      const { data } = await supabase.rpc('buscar_cliente_loja', { p_empresa_id: empId, p_telefone: tel })
      if (!data) return
      reconhecidoRef.current = true
      setReconhecido(true)
      setNomeCadastro(data.nome || null)
      // O endereço que veio do cadastro — pra saber depois se ainda é ele que
      // está na tela (CDBom 16/10: cliente de Jardins confirmou "é meu" e saiu
      // com o endereço e a taxa de Ponta Negra de quem usou o número antes).
      enderecoCadastroRef.current = chaveEndereco({ rua: data.endereco, numero: data.numero, cidade: data.cidade })
      setReconfirmar(!!data.reconfirmar_endereco) // marcado no banco → força remarcar o mapa
      setMotivoReconfirmar(data.reconfirmar_motivo ?? null)
      // Pino que ESTE cliente já apontou no mapa (mig 0160). Só o manual volta:
      // ponto que o buscador chutou não é confiável pra calcular taxa — foi ele
      // que cobrou R$ 8 de quem morava a 500 m. Quem aplica é o efeito abaixo,
      // depois de conferir que o endereço na tela é o mesmo do pino.
      if (data.endereco_pin_manual && data.endereco_lat != null && data.endereco_lng != null) {
        setPinSalvo({ lat: Number(data.endereco_lat), lng: Number(data.endereco_lng), ref: data.endereco_pin_ref || null })
      }
      setForm(prev => ({
        ...prev,
        nome:        prev.nome.trim()        ? prev.nome        : (data.nome || ''),
        email:       prev.email.trim()       ? prev.email       : (data.email || ''),
        cep:         prev.cep.trim()         ? prev.cep         : (data.cep || ''),
        rua:         prev.rua.trim()         ? prev.rua         : (data.endereco || ''),
        numero:      prev.numero.trim()      ? prev.numero      : (data.numero || ''),
        complemento: prev.complemento.trim() ? prev.complemento : (data.complemento || ''),
        estado:      prev.estado             ? prev.estado      : (data.estado || ''),
        cidade:      prev.cidade             ? prev.cidade      : (data.cidade || ''),
        bairro:      prev.bairro.trim()      ? prev.bairro      : (data.bairro || ''),
      }))
      if (data.estado) carregarCidades(data.estado, data.cidade)
    }, 700)
    return () => clearTimeout(t)
  }, [form.telefone, state])

  // Reaproveita o pino que o cliente já apontou, desde que o endereço na tela
  // ainda seja o mesmo a que aquele pino pertence. É isto que impede o buscador
  // de mapa de reescrever, a cada pedido, um acerto que o cliente já fez à mão.
  useEffect(() => {
    if (!pinSalvo || tipo !== 'entrega') return
    if (chaveEndereco(form) !== pinSalvo.ref) return
    if (coordCliente && pinManualRef.current) return
    pinManualRef.current = true
    setCoordCliente({ lat: pinSalvo.lat, lng: pinSalvo.lng })
  }, [pinSalvo, form.rua, form.numero, form.bairro, form.cidade, tipo, coordCliente]) // eslint-disable-line react-hooks/exhaustive-deps

  // Geocodifica o endereço (debounced) pra estimar a taxa por distância mesmo sem
  // abrir o mapa. Se o cliente já marcou o ponto no mapa, não sobrescreve.
  useEffect(() => {
    if (tipo !== 'entrega' || pinManualRef.current || !state?.empresaId) return
    const rua = form.rua.trim(), cidade = form.cidade
    if (!rua || !cidade) return
    // SÓ depois do número. Sem ele o buscador devolve um ponto no meio da rua —
    // e o cliente, vendo um pino já posto no mapa, confirma sem mexer. Era daí
    // que saía a taxa errada. Mapa vazio pedindo o número é melhor que pino
    // errado que parece certo.
    // No celular o pino vem ANTES do número (passo do mapa, com a pessoa
    // obrigada a confirmar), então ali o ponto da rua serve de ponto de partida.
    const ehCelular = window.matchMedia('(max-width: 899px)').matches
    if (!form.numero.trim() && !ehCelular) return
    const t = setTimeout(async () => {
      const c = await geocodeEndereco({ empresaId: state?.empresaId, rua, numero: form.numero, bairro: form.bairro, cidade, estado: form.estado, cep: form.cep })
      // O endereço escrito passa a valer a partir DESTE ponto (ver o reverse do
      // pino): é daqui que se mede se o pino andou de verdade depois.
      if (c && !pinManualRef.current) { pontoEnderecoRef.current = c; setCoordCliente(c) }
    }, 900)
    return () => clearTimeout(t)
  }, [form.rua, form.numero, form.bairro, form.cidade, form.estado, form.cep, tipo, state])

  // Busca as ruas da cidade pelo nome (ViaCEP ao contrário). A cidade/UF vem do
  // que o cliente escolheu ou, se ainda não escolheu, da PRÓPRIA LOJA — que é
  // onde mora a maioria de quem pede. Assim ele digita a rua já na primeira
  // linha, sem precisar preencher estado e cidade antes.
  useEffect(() => {
    if (tipo !== 'entrega') return
    const termo = form.rua.trim()
    const uf = (form.estado || lojaEndereco?.estado || '').trim()
    const cid = (form.cidade || lojaEndereco?.cidade || '').trim()
    if (termo.length < 3 || !uf || cid.length < 3) { setRuaSugestoes([]); setRuaNaoAchou(false); return }
    let vivo = true
    setRuaBuscando(true)
    const t = setTimeout(async () => {
      try {
        // Google primeiro. Se ele achar, a lista e dele; o dos Correios entra
        // embaixo, porque loteamento novo as vezes so existe la.
        const doGoogle = await sugerirRuasGoogle({
          empresaId: state?.empresaId, texto: termo,
          lat: lojaEndereco?.latitude, lng: lojaEndereco?.longitude,
        })
        if (vivo && doGoogle.length) { setRuaSugestoes(doGoogle); setRuaNaoAchou(false) }

        const buscar = async (q, cidadeAlvo = cid) => {
          if (!q || q.length < 3 || !cidadeAlvo) return []
          try {
            const r = await fetch(`https://viacep.com.br/ws/${uf}/${encodeURIComponent(cidadeAlvo)}/${encodeURIComponent(q)}/json/`)
            const j = await r.json()
            return Array.isArray(j) ? j : []
          } catch { return [] }
        }
        // A busca do ViaCEP é literal: ela procura o texto INTEIRO dentro do
        // nome oficial. "Rua Eliane Barros" não acha "Rua Doutora Eliane
        // Barros" — o "Doutora" no meio quebra. Então:
        //   1) tira o tipo do logradouro (Rua, Av., Travessa...), que o cliente
        //      escreve e o cadastro guarda de outro jeito;
        //   2) não achando, tenta a maior palavra do que ele digitou, que é a
        //      que identifica a rua ("barros", "eliane").
        const semTipo = termo
          .replace(/^(r|rua|av|avn|avenida|trav|travessa|al|alameda|pc|praca|praça|rod|rodovia|estr|estrada|beco|conj|conjunto|lot|loteamento|vl|vila)\.?\s+/i, '')
          // Grafia popular: "Lurdes" no cadastro oficial é "Lourdes".
          .replace(/\blurdes\b/gi, 'Lourdes')
          .trim()
        const maior = semTipo.split(/\s+/).filter(w => w.length >= 4).sort((x, y) => y.length - x.length)[0]
        // Procura primeiro na cidade em jogo; não achando, nas outras em que a
        // loja já entregou. A lista mostra o bairro e a cidade de cada rua, e
        // escolher uma delas já preenche a cidade certa no formulário — que é
        // como a cliente de Natal acha a rua dela numa loja de São Gonçalo.
        // Sem repetir a cidade escrita de outro jeito ("Natal", "NATAL", "NATAL - RN"):
        // na CDBom elas ocupavam as 3 vagas e São Gonçalo ficava de fora. A cidade
        // da loja entra sempre.
        const normCid = s => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '')
          .toLowerCase().replace(/\s*-\s*[a-z]{2}$/, '').replace(/\s+/g, ' ').trim()
        const vistasCid = new Set()
        // Região toda: a busca varre a Grande Natal de uma vez (as consultas vão em
        // paralelo), porque cliente de uma cidade pede em loja de outra — a rua
        // dela não pode depender de a loja já ter entregado lá.
        const regiao = uf.toUpperCase() === 'RN' ? REGIAO_GRANDE_NATAL : []
        const cidadesParaTentar = [cid, lojaEndereco?.cidade, ...cidadesLoja, ...regiao]
          .filter(c => c && c.trim().length >= 3)
          .map(c => c.replace(/\s*-\s*[A-Za-z]{2}$/, '').trim())
          .filter(c => { const k = normCid(c); if (vistasCid.has(k)) return false; vistasCid.add(k); return true })
          .slice(0, 12)
        // Procura em TODAS as cidades e JUNTA. Parar na primeira que devolvesse
        // alguma coisa era o furo: o ViaCEP casa pedaço de nome, então
        // "sebastiana" achava "Sebastiana Benevides" em São Gonçalo, a busca
        // dava por encerrada e nunca chegava em Natal — onde fica a "Sebastiana
        // Andrade" que a cliente tinha acabado de digitar.
        const listas = await Promise.all(cidadesParaTentar.map(c => buscar(semTipo || termo, c)))
        let d = listas.flat()
        if (!d.length && maior) {
          const listas2 = await Promise.all(cidadesParaTentar.map(c => buscar(maior, c)))
          d = listas2.flat()
        }
        // Não achou na região: varre o ESTADO todo, cidade por cidade (o ViaCEP não
        // busca só por UF). Em lotes pra não martelar o serviço, parando assim que
        // alguma rua casar inteira. Usa a palavra mais longa, que tolera grafia.
        if (!d.some(x => ruaCasouInteira(x.logradouro, semTipo || termo))) {
          const todas = await cidadesDoEstado(uf)
          const feitas = new Set(cidadesParaTentar.map(normCid))
          const restantes = todas.filter(c => !feitas.has(normCid(c)))
          const alvo = maior || semTipo || termo
          for (let i = 0; i < restantes.length && vivo; i += 15) {
            const lote = await Promise.all(restantes.slice(i, i + 15).map(c => buscar(alvo, c)))
            d = [...d, ...lote.flat()]
            if (d.some(x => ruaCasouInteira(x.logradouro, semTipo || termo))) break
          }
        }
        // O ESTADO INTEIRO entra sempre que NENHUMA rua casou com tudo o que ele
        // escreveu — não só quando a lista está vazia. Uma lista com a rua
        // errada dentro é pior que uma lista vazia: parece resposta.
        if (!d.some(x => ruaCasouInteira(x.logradouro, semTipo || termo))) {
          const doEstado = await buscarRuaNoEstado(uf, semTipo || termo)
          d = [...d, ...doEstado]
        }
        if (!vivo) return
        // Sem repetir a mesma rua em CEPs diferentes: numa avenida longa o
        // ViaCEP devolve dezenas de linhas iguais e a lista vira ruído.
        const vistas = new Set()
        const lista = (Array.isArray(d) ? d : []).filter(x => {
          const k = `${x.logradouro}|${x.bairro}|${x.localidade}`
          if (vistas.has(k)) return false
          vistas.add(k)
          return !!x.logradouro
        })
        // O que ele escreveu vem primeiro. Sem isto a rua certa de Natal
        // aparecia embaixo da rua parecida de São Gonçalo, e ninguém rola uma
        // lista de sugestão até o fim.
        lista.sort((a, b) => pontosDaRua(b.logradouro, semTipo || termo) - pontosDaRua(a.logradouro, semTipo || termo))
        // O Google fica NO TOPO: ele e o unico que entende numero de casa e
        // nome de lugar. Os Correios ficam embaixo porque loteamento novo as
        // vezes so existe no cadastro deles.
        const juntas = [...doGoogle, ...lista].slice(0, 8)
        setRuaSugestoes(juntas)
        setRuaNaoAchou(juntas.length === 0)
      } catch { if (vivo) { setRuaSugestoes([]); setRuaNaoAchou(true) } }
      finally { if (vivo) setRuaBuscando(false) }
    }, 500)
    return () => { vivo = false; clearTimeout(t); setRuaBuscando(false) }
  }, [form.rua, form.estado, form.cidade, lojaEndereco, tipo, cidadesLoja])

  // As cidades que a loja já atendeu — carregadas uma vez, usadas como segunda
  // tentativa da busca de rua.
  useEffect(() => {
    const empId = state?.empresaId
    if (!empId) return
    let vivo = true
    supabase.rpc('cidades_que_a_loja_atende', { p_empresa_id: empId })
      .then(({ data }) => { if (vivo && Array.isArray(data)) setCidadesLoja(data) })
    return () => { vivo = false }
  }, [state?.empresaId])

  // Chegar no checkout já é sinal de intenção de compra (funil da Meta).
  // As tags já foram carregadas na vitrine — aqui só dispara o evento.
  useEffect(() => {
    if (!state?.itens?.length) return
    iniciarCheckout(state.itens, Number(state.subtotal ?? 0) + Number(state.taxaEntrega ?? 0))
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  // ── O preço que vale é o do banco, não o que está no navegador ──────────
  // A sacola mora no localStorage e sobrevive dias. A loja conferiu isso ao
  // ABRIR a vitrine, mas quem deixou a aba aberta desde de manhã pula essa
  // conferência: foi assim que o #1090 da CDBom fechou 12 pacotes de gelo a
  // R$ 5,00 com o "5+ por R$ 2,50" cadastrado e valendo o dia inteiro.
  //
  // Aqui é o funil por onde TODO pedido passa. Só corrige pra baixo: o cliente
  // não pode ser surpreendido com preço maior do que o que ele viu na sacola.
  const [itensConferidos, setItensConferidos] = useState(null)
  useEffect(() => {
    const lista = state?.itens
    if (!Array.isArray(lista) || !lista.length) return
    let vivo = true
    ;(async () => {
      const ids = [...new Set(lista.map(i => i.id).filter(Boolean))]
      if (!ids.length) return
      const { data } = await supabase.from('produtos')
        .select('id, preco_venda, preco_promocional, faixas_preco').in('id', ids)
      if (!vivo || !Array.isArray(data) || !data.length) return
      const porId = new Map(data.map(p => [String(p.id), p]))
      let mudou = false
      const conferida = lista.map(i => {
        const prod = porId.get(String(i.id))
        // Item montado fecha o preço na montagem (com o rateio dos sabores
        // pagos); refazer essa conta aqui erraria o adicional.
        if (!prod || i.complementos?.length) return i
        const hoje = precoPorQuantidade(prod.preco_venda, prod.faixas_preco, i.quantidade, prod.preco_promocional)
        const valor = Math.min(Number(i.preco) || 0, hoje)
        if (valor === Number(i.preco)) return i
        mudou = true
        return { ...i, preco: valor }
      })
      if (mudou) setItensConferidos(conferida)
    })()
    return () => { vivo = false }
  }, [state?.itens])

  if (!state?.itens?.length) {
    return <Navigate to="/lojas" replace />
  }

  const { empresaId, empresaNome, taxaEntrega } = state
  const itens = itensConferidos ?? state.itens
  const subtotal = itensConferidos
    ? Math.round(itens.reduce((s, i) => s + Number(i.quantidade) * Number(i.preco), 0) * 100) / 100
    : state.subtotal
  // Taxa por distância (faixas por km da loja) a partir do ponto do cliente;
  // se não der pra calcular, cai na taxa fixa passada pela loja.
  const temFaixas = Array.isArray(lojaEndereco?.taxas_entrega_km) && lojaEndereco.taxas_entrega_km.length > 0
  // BAIRRO primeiro: se o bairro do cliente estiver configurado, ele manda (taxa fixa ou bloqueio).
  const cfgBairro = acharBairroCfg(lojaEndereco?.taxas_entrega_bairro, form.bairro, form.cidade, lojaEndereco?.cidade)
  const bairroBloqueado = tipo === 'entrega' && !!cfgBairro && cfgBairro.entrega === false
  const bairroTaxaFixa = !!cfgBairro && cfgBairro.entrega !== false
  const pelaRua = !!lojaEndereco?.taxa_pela_rua
  const pontoChave = coordCliente ? `${coordCliente.lat},${coordCliente.lng}` : null
  const rotaAtual = rotaCliente && rotaCliente.para === pontoChave ? rotaCliente : null
  // Só espera o Google quando a taxa sai mesmo do km (bairro fixo não precisa)
  const rotaCalculando = pelaRua && !!pontoChave && !rotaAtual && !bairroTaxaFixa
  const taxaCalculada = (() => {
    if (tipo === 'retirada') return 0
    // 1) taxa fixa do bairro (ignora o km)
    if (bairroTaxaFixa) return Number(cfgBairro.taxa) || 0
    // 2) km (fallback pros bairros não configurados)
    if (coordCliente && lojaEndereco?.latitude && lojaEndereco?.longitude && temFaixas) {
      const reta = haversineKm(coordCliente.lat, coordCliente.lng, Number(lojaEndereco.latitude), Number(lojaEndereco.longitude))
      const dist = pelaRua ? kmCobrado(rotaAtual?.km, reta, lojaEndereco?.fator_rua) : reta
      const t = calcTaxaKm(lojaEndereco.taxas_entrega_km, dist)
      if (t != null) return t
    }
    return taxaEntrega
  })()
  // FORA DO RAIO não entrega (29/10/2026). O raio só aparecia como aviso no
  // mapa e o pedido saía cobrando a última faixa: CL Pescados, raio de 3 km,
  // cliente em Novo Amarante pagando R$ 8 (a faixa de 3 km). Mede com o MESMO
  // km da taxa (rua se a loja cobra pela rua, meia faixa mais perto). Bairro
  // com taxa fixa cadastrada continua passando: a loja disse que entrega lá.
  const raioLoja = Number(lojaEndereco?.raio_entrega_km) || 0
  const distCliente = (coordCliente && lojaEndereco?.latitude && lojaEndereco?.longitude)
    ? (() => {
        const reta = haversineKm(coordCliente.lat, coordCliente.lng, Number(lojaEndereco.latitude), Number(lojaEndereco.longitude))
        return pelaRua ? kmCobrado(rotaAtual?.km, reta, lojaEndereco?.fator_rua) : reta
      })()
    : null
  const foraDoRaio = tipo === 'entrega' && raioLoja > 0 && distCliente != null
    && !bairroTaxaFixa && !bairroBloqueado && !rotaCalculando
    && meiaFaixa(distCliente) > raioLoja
  // Precisa marcar o ponto pra saber a taxa? (só quando é por km — bairro com taxa fixa não precisa)
  // Loja pela rua: segura também enquanto o Google calcula o caminho, senão o
  // cliente via a taxa da reta e ela pulava um segundo depois.
  const taxaPendente = tipo === 'entrega' && temFaixas && !bairroTaxaFixa && !bairroBloqueado
    && (!coordCliente || (pelaRua && rotaCalculando))

  useEffect(() => {
    if (!rotaCalculando || !lojaEndereco?.latitude) return
    let vivo = true
    const para = pontoChave
    // Espera o pino parar: arrastar dispara a cada movimento.
    const t = setTimeout(async () => {
      const km = await kmPelaRua({
        empresaId: state?.empresaId,
        origem: { lat: Number(lojaEndereco.latitude), lng: Number(lojaEndereco.longitude) },
        destino: coordCliente,
      })
      // km null = Google falhou: grava assim mesmo e a taxa sai pela reta.
      if (vivo) setRotaCliente({ para, km })
    }, 600)
    return () => { vivo = false; clearTimeout(t) }
  }, [rotaCalculando, pontoChave]) // eslint-disable-line react-hooks/exhaustive-deps

  // A taxa NÃO PODE sair no chute. Quando o cálculo não fecha, o código caía em
  // `taxaEntrega` (a taxa fixa da loja) — e loja que cobra por km deixa esse
  // campo em 0, então o pedido saía DE GRAÇA sem ninguém perceber. Aconteceu 4x
  // na Zebu em 30 dias.
  //
  // Dois jeitos de não fechar:
  //   1. a config da loja não carregou (rede falhou) → não dá pra saber a taxa;
  //   2. cobra por km e o endereço ainda não virou ponto no mapa.
  // Nos dois casos é melhor segurar o botão do que entregar grátis.
  const configNaoCarregou = tipo === 'entrega' && lojaEndereco === null
  const taxaIndefinida = !bairroBloqueado && (configNaoCarregou || taxaPendente)
  // Tem ponto, só falta o Google dizer os km pela rua: é espera, não "marque no mapa".
  const calculandoEntrega = configNaoCarregou || (taxaPendente && !!coordCliente)

  // A rua/bairro digitados batem com o CEP? Se o cliente trocou na mão pra um
  // endereço de outro bairro (caso do pedido torto), avisa — sem bloquear.
  const cepDivergente = (() => {
    if (!cepInfo || tipo !== 'entrega') return null
    // Mesma régua que confere o ponto do buscador (mesmoLugar): "Av. Industrial"
    // e "Avenida Industrial" são a mesma rua, e o aviso não pode disparar à toa.
    const bairroBate = !cepInfo.bairro || !form.bairro.trim() || mesmoLugar(form.bairro, cepInfo.bairro)
    const ruaBate = !cepInfo.rua || !form.rua.trim() || mesmoLugar(form.rua, cepInfo.rua)
    if (bairroBate && ruaBate) return null
    return { rua: cepInfo.rua, bairro: cepInfo.bairro }
  })()
  // Desconto no frete acima de um valor (mig 0470). taxaCalculada é a cheia;
  // taxaAplicada é o que o cliente paga.
  const promoFrete = freteDesconto(lojaEndereco, { subtotal, taxa: taxaCalculada, distKm: distCliente })
  const freteAbatido = tipo === 'entrega' && !taxaPendente && !bairroBloqueado && !foraDoRaio ? promoFrete.desconto : 0
  const taxaAplicada = Math.round((taxaCalculada - freteAbatido) * 100) / 100
  const totalBruto = subtotal + taxaAplicada
  // O que vai pro funil: só a taxa que o cliente realmente viu. Enquanto ela
  // está indefinida (ou o bairro nem é atendido) o número seria chute, e chute
  // no relatório é pior que campo vazio.
  taxaFunilRef.current = (taxaIndefinida || bairroBloqueado || foraDoRaio) ? null : taxaAplicada

  // Crédito da loja (mig 0178). O saldo aparece pelo telefone porque no
  // checkout da loja online nao existe login: o cliente so e criado no momento
  // do envio, e o telefone e a unica chave que ja esta na tela.
  //
  // Nunca cobre a conta inteira - a loja precisa receber alguma coisa, e pedido
  // de R$ 0 quebra o PIX. O servidor recusa tambem, isto aqui e so pra tela nao
  // oferecer o que vai ser negado.
  const cashbackMax = Math.max(0, Math.round((totalBruto - 0.01) * 100) / 100)
  const cashbackUsado = usarCashback ? Math.min(saldoCashback, cashbackMax) : 0
  // Acréscimo da forma de pagamento (mig 0223). Incide sobre o que vai passar na
  // maquineta de verdade — ou seja, depois do cashback abatido. Loja que não
  // cobra tem 0 e nada muda.
  // Enquanto a entrega está "a calcular", o acréscimo sai só sobre o que já é
  // certo: mostrar 5% de um total que a tela nem exibe ainda parecia conta
  // errada. Marcado o endereço, os dois números sobem juntos.
  const baseCartao = Math.max(0, Math.round(
    ((subtotal + (taxaIndefinida ? 0 : taxaAplicada)) - cashbackUsado) * 100) / 100)

  // Duas formas (mig 0274): o cliente diz quanto vai na 1ª e o resto cai na 2ª
  // sozinho — a conta sempre fecha. A divisão é sobre o valor SEM a taxa do
  // cartão; o acréscimo incide só na parte que passa na maquineta.
  const dividindo = dividir && !!forma2 && forma2 !== form.pagamento
  // Com a entrega "a calcular" a base ainda não é número — a divisão espera.
  const baseDividir = Number.isFinite(baseCartao) ? baseCartao : 0
  const base1 = dividindo
    ? Math.min(baseDividir, Math.max(0, Math.round((parseFloat(String(valor1).replace(',', '.')) || 0) * 100) / 100))
    : baseCartao
  const base2 = dividindo ? Math.round((baseDividir - base1) * 100) / 100 : 0
  const acrescimo1 = Math.round(base1 * repassePct(lojaEndereco, form.pagamento)) / 100
  const acrescimo2 = dividindo ? Math.round(base2 * repassePct(lojaEndereco, forma2)) / 100 : 0
  const acrescimoPagamento = Math.round((acrescimo1 + acrescimo2) * 100) / 100
  const total = Math.round((baseCartao + acrescimoPagamento) * 100) / 100
  const partesPag = dividindo
    ? [
        { forma: form.pagamento, valor: Math.round((base1 + acrescimo1) * 100) / 100 },
        { forma: forma2, valor: Math.round((base2 + acrescimo2) * 100) / 100 },
      ]
    : null
  const formasEscolhidas = dividindo ? [form.pagamento, forma2] : [form.pagamento]
  const valorDinheiro = partesPag ? (partesPag.find(p => p.forma === 'dinheiro')?.valor ?? 0) : total
  const pctCartaoEscolhido = formasEscolhidas.map(f => repassePct(lojaEndereco, f)).find(p => p > 0) ?? 0

  // Encomenda: a entrada vai pelo PIX online (QR do Mercado Pago) e o resto é
  // pago na retirada, em dinheiro ou cartão. Reaproveita o pagamento dividido.
  // A dona define o % (empresas.encomenda_entrada_pct, 50 por padrão); o banco
  // confere de novo no insert.
  const formasRestoEnc = formasLoja.filter(f => f !== 'pix' && f !== 'pix_entrega')
  const encSemPix = encomenda && !formasLoja.includes('pix')
  const entradaEnc = encomenda ? Math.ceil(Math.round(baseDividir * entradaPct * 1000) / 1000) / 100 : 0
  useEffect(() => {
    if (!encomenda || encSemPix) return
    if (form.pagamento !== 'pix') set('pagamento', 'pix')
    if (entradaPct < 100 && formasRestoEnc.length) {
      if (!dividir) setDividir(true)
      if (!forma2 || !formasRestoEnc.includes(forma2)) setForma2(formasRestoEnc[0])
      if (baseDividir > 0) setValor1(entradaEnc.toFixed(2).replace('.', ','))
    } else if (dividir) {
      setDividir(false)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [encomenda, encSemPix, entradaPct, baseDividir, entradaEnc, dividir, forma2, form.pagamento, lojaEndereco])

  // Pedido mínimo (só entrega, conta o subtotal dos produtos — sem a taxa)
  const pedidoMinimo = Number(lojaEndereco?.pedido_minimo ?? 0)
  const faltaMinimo = tipo === 'entrega' && pedidoMinimo > 0 && subtotal < pedidoMinimo
  const faltamParaMinimo = faltaMinimo ? (pedidoMinimo - subtotal) : 0

  // Campos que definem ONDE o pino está. Mexeu num deles, o pino que estava
  // valendo não vale mais — senão o cliente muda de casa (ou corrige o número)
  // e continua pagando a taxa do endereço velho.
  const CAMPOS_DO_PINO = ['rua', 'numero', 'bairro', 'cidade', 'estado', 'cep']

  function set(field, value) {
    // Só invalida em mudança de verdade: carregarCidades reescreve a mesma
    // cidade ao voltar do cadastro e derrubaria o pino recuperado à toa.
    // O número NÃO derruba um pino que a própria pessoa já marcou: no celular o
    // pino vem antes do número, e GPS não sabe em qual casa da rua ele fica.
    if (CAMPOS_DO_PINO.includes(field) && form[field] !== value
        && !(field === 'numero' && pinManualRef.current)) {
      setCoordCliente(null)
      pinManualRef.current = false
    }
    setForm(prev => ({ ...prev, [field]: value }))
    if (errors[field]) setErrors(prev => ({ ...prev, [field]: null }))
  }

  // Cliente confirmou o ponto no mapa: fixa o pino, calcula a taxa e preenche o endereço.
  // `manual` diz se o ponto saiu do DEDO do cliente ou se ele só confirmou o que
  // o buscador de mapa tinha chutado — só o primeiro é bom o bastante pra virar
  // o pino oficial do cadastro dele (mig 0160).
  // Mapa embutido: cada arrasto já vale, sem botão de confirmar.
  // QUEM MANDA NO ENDEREÇO É O PINO.
  //
  // Dava pra digitar a rua certa, arrastar o pino pra porta da loja e pagar a
  // taxa mínima: a conta é pela distância do pino, mas o papel saía com a rua
  // digitada. Marajó #298 (06/09/2026): endereço na Pajuçara, pino a 50 m da
  // pizzaria, R$ 3,00 numa entrega de R$ 6,00.
  //
  // Agora, mexeu no pino, o endereço passa a ser o DAQUELE ponto. Quem tentar
  // baratear arrastando o pino pra perto da loja recebe o pedido com a rua da
  // loja escrita — e é pra lá que o motoboy vai. No uso honesto não muda nada:
  // o máximo que acontece é ajustar o pino dentro da própria rua.
  const mesmaRua = (a, b) => String(a ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
    === String(b ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()

  function enderecoPeloPino(lat, lng) {
    clearTimeout(reverseTimer.current)
    // Espera o dedo parar: o arrasto dispara a cada movimento e o Nominatim
    // aceita 1 consulta por segundo.
    reverseTimer.current = setTimeout(async () => {
      const a = await reverseGeocode(lat, lng)
      // Mapa sem resposta (ou sem rua no ponto) NÃO apaga o que a pessoa
      // escreveu — endereço em branco é pedido perdido.
      if (!a?.rua) return
      const cepFmt = a.cep && a.cep.length === 8 ? `${a.cep.slice(0, 5)}-${a.cep.slice(5)}` : ''
      // A decisão é tomada AQUI, e não dentro do setForm: o React só executa a
      // função do setState na hora de renderizar, então a variável que marcava
      // "mudou" ainda era falsa quando eu ia usá-la — e o aviso na tela nunca
      // aparecia, mesmo com o endereço já trocado. Trocar o endereço de alguém
      // sem avisar é o oposto do que isto veio fazer.
      const atual = formRef.current ?? {}
      if (mesmaRua(atual.rua, a.rua)) { pontoEnderecoRef.current = { lat, lng }; return }
      // O QUE MANDA É QUANTO O PINO ANDOU, não o bairro.
      //
      // Antes eu só reescrevia quando mudava de bairro, e no mapa pequeno
      // ninguém anda o bastante pra sair do bairro: a pessoa arrastava pra
      // outra rua e o nome ficava o mesmo. Era preciso ampliar e confirmar pra
      // ver o endereço mudar, o que não faz sentido nenhum.
      //
      // Mas reescrever a QUALQUER movimento também não serve: testado em
      // 06/09/2026, dois pontos a 45 METROS perto de uma esquina voltaram ruas
      // diferentes ("Avenida das Fronteiras" e "Rua dos Coqueiros"). Trocar a
      // rua certa de quem mora na esquina manda o motoboy pro lugar errado, que
      // é pior que taxa errada.
      //
      // 150 m separa as duas coisas: acertar o portão é ajuste (fica como
      // está); mudar de rua é mudança (o pino manda). A régua é o ponto de onde
      // veio o endereço que está escrito, não o pino anterior — senão bastava
      // arrastar de 100 em 100 metros pra atravessar a cidade sem nunca
      // reescrever.
      const ref = pontoEnderecoRef.current
      if (ref && haversineKm(lat, lng, ref.lat, ref.lng) < 0.15) return

      setForm(prev => ({
        ...prev,
        rua:    a.rua,
        bairro: a.bairro || prev.bairro,
        cidade: a.cidade || prev.cidade,
        estado: a.estado || prev.estado,
        // O número é da casa, e GPS não sabe número: fica o que a pessoa pôs.
        cep:    cepFmt || prev.cep,
      }))
      setEnderecoDoPino({ rua: a.rua, bairro: a.bairro || '' })
      pontoEnderecoRef.current = { lat, lng }
      if (a.estado && a.estado !== atual.estado) carregarCidades(a.estado, a.cidade || '')
    }, 900)
  }

  function pontoDoMapa({ lat, lng, manual, origem }) {
    if (manual) pinManualRef.current = true
    setCoordCliente(prev =>
      prev && Math.abs(prev.lat - lat) < 1e-7 && Math.abs(prev.lng - lng) < 1e-7
        ? prev
        : { lat, lng })
    // Só quando foi a PESSOA que mexeu. O pino que o buscador põe sozinho já
    // veio do endereço digitado — reescrever ali seria o mapa discutindo com
    // ele mesmo.
    //
    // O GPS automático também não reescreve: ele diz onde o CELULAR está, que
    // não é necessariamente onde a entrega é. Quem pede do trabalho pra casa
    // teria o endereço trocado sem perceber. O ponto entra (é ele que vale pra
    // taxa e pro entregador), a rua digitada fica — e, se os dois estiverem
    // longe, o aviso amarelo do mapa manda conferir.
    if (manual && origem !== 'gps') enderecoPeloPino(lat, lng)
  }

  // O MAPA ABRE NA CARA assim que o endereço fica completo.
  //
  // O mapa embutido já ficava aberto na página, e mesmo assim 3 de cada 4
  // clientes nunca encostavam nele: fechavam o pedido com o chute do buscador,
  // que muda de um pedido pro outro e manda o motoboy pra rua errada.
  //
  // Agora, quando ele termina de digitar o número, o mapa sobe por cima de tudo
  // com o pino já no lugar que o buscador achou (ou no GPS, se ele permitiu) e
  // a única saída é o botão de salvar. Ninguém mais fecha o pedido sem ter
  // olhado onde o entregador vai parar.
  //
  // Uma vez por sessão, e nunca pra quem já tem ponto travado no cadastro —
  // esse já apontou a casa um dia e não precisa apontar de novo.
  const jaForcouMapa = useRef(false)
  const pinAssinaturaRef = useRef('')
  const [mapaForcado, setMapaForcado] = useState(false)
  useEffect(() => {
    if (tipo !== 'entrega' || pinSalvo || jaForcouMapa.current) return
    // Celular: o mapa só sobe quando a pessoa toca em "Próximo" na tela de entrega
    // (proximoPasso) — antes disso ela ainda está preenchendo o endereço.
    if (window.matchMedia('(max-width: 899px)').matches) return
    if (!lojaEndereco?.latitude || !lojaEndereco?.longitude) return
    if (!form.rua.trim() || !form.numero.trim() || !form.bairro.trim()) return
    // Espera parar de digitar: sem isso o mapa pulava no "1" de "151".
    const t = setTimeout(() => {
      if (jaForcouMapa.current) return
      jaForcouMapa.current = true
      setMapaForcado(true)
      setMapaAberto(true)
    }, 1200)
    return () => clearTimeout(t)
  }, [tipo, pinSalvo, lojaEndereco, form.rua, form.numero, form.bairro])

  function confirmarMapa({ lat, lng, manual }) {
    pinAssinaturaRef.current = [form.rua, form.numero, form.bairro, form.cidade].join('|').toLowerCase()
    pinManualRef.current = !!manual
    setCoordCliente({ lat, lng })
    setMapaForcado(false)
    setMapaAberto(false)
    reverseGeocode(lat, lng).then(a => {
      if (!a) return
      const cepFmt = a.cep && a.cep.length === 8 ? `${a.cep.slice(0, 5)}-${a.cep.slice(5)}` : ''
      setForm(prev => ({
        ...prev,
        rua:    a.rua    || prev.rua,
        bairro: a.bairro || prev.bairro,
        cidade: a.cidade || prev.cidade,
        estado: a.estado || prev.estado,
        cep:    prev.cep || cepFmt,
      }))
      if (a.rua && !mesmaRua(form.rua, a.rua)) setEnderecoDoPino({ rua: a.rua, bairro: a.bairro || '' })
      if (a.estado && a.estado !== form.estado) carregarCidades(a.estado, a.cidade || '')
    })
  }

  // A lista de cidades vem do IBGE. Quando ele engasga — e engasga — o
  // `catch` deixava a lista VAZIA: o cliente ficava com um campo obrigatório
  // que não abre, sem retentativa, sem aviso e sem saída. Aconteceu com um
  // cliente da CDBom em 05/09/2026: endereço todo preenchido, mapa com o pino
  // no lugar, e o pedido travado no "Selecione a cidade".
  //
  // Agora são três camadas: a lista guardada do último acesso (o cliente de uma
  // loja é quase sempre do mesmo estado), três tentativas com tempo limite, e —
  // se ainda assim não vier — o campo vira texto livre pra pessoa digitar.
  async function carregarCidades(uf, cidadeParaSelecionar = '') {
    setLoadingCidades(true)
    const chaveCache = `dco-cidades-${uf}`
    try {
      let lista = []
      try {
        const guardado = JSON.parse(localStorage.getItem(chaveCache) || 'null')
        if (Array.isArray(guardado) && guardado.length) { lista = guardado; setCidades(guardado) }
      } catch { /* cache torto: ignora e busca */ }

      for (let tentativa = 1; tentativa <= 3 && !lista.length; tentativa++) {
        const data = await buscarJson(
          `https://servicodados.ibge.gov.br/api/v1/localidades/estados/${uf}/municipios?orderBy=nome`,
          6000,
        )
        if (Array.isArray(data) && data.length) lista = data.map(c => c.nome)
        else if (tentativa < 3) await new Promise(r => setTimeout(r, 800))
      }
      setCidades(lista)
      setCidadeLivre(!lista.length)
      if (lista.length) {
        try { localStorage.setItem(chaveCache, JSON.stringify(lista)) } catch { /* sem espaço: tudo bem */ }
      }
      if (cidadeParaSelecionar && !lista.length) {
        // Sem lista, a cidade que o CEP (ou a rua escolhida) disse é a melhor
        // informação que existe. Escrever ela é sempre melhor que deixar o
        // campo vazio esperando uma lista que não vem.
        setForm(prev => (prev.cidade ? prev : { ...prev, cidade: cidadeParaSelecionar }))
        setErrors(prev => (prev.cidade ? { ...prev, cidade: null } : prev))
      }
      if (cidadeParaSelecionar && lista.length) {
        const match = lista.find(c => c.toLowerCase() === cidadeParaSelecionar.toLowerCase())
        // setForm direto, NÃO o set(): isto é preenchimento automático (cadastro
        // do cliente, CEP, ponto do mapa), não o cliente trocando de cidade — se
        // passasse pelo set() derrubaria o pino que acabou de ser marcado.
        if (match) {
          setForm(prev => (prev.cidade === match ? prev : { ...prev, cidade: match }))
          setErrors(prev => (prev.cidade ? { ...prev, cidade: null } : prev))
        }
      }
    } catch {
      setCidades([])
      setCidadeLivre(true)
    } finally {
      setLoadingCidades(false)
    }
  }


  // Escolheu a rua na lista: preenche bairro, CEP, cidade e estado de uma vez.
  async function escolherRua(r) {
    // ESCOLHEU UMA DO GOOGLE: ele devolve o endereco ja separado (rua, numero,
    // bairro, cidade, CEP) e o ponto EXATO daquele lugar — sem adivinhar
    // grafia, que e o que o caminho antigo erra. O titulo da lista ja vem com
    // o numero ("Av. Nascimento de Castro, 81"), entao jogar ele no campo da
    // rua deixaria o numero dentro do nome; o que vale sao as PARTES.
    if (r.place_id) {
      setRuaSugestoes([]); setRuaAberta(false)
      try {
        const base = import.meta.env.VITE_SUPABASE_URL ?? 'https://ycytrsqdvrviihkqfvno.supabase.co'
        const chave = import.meta.env.VITE_SUPABASE_ANON_KEY
        const resp = await fetch(`${base}/functions/v1/geocodificar-google`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', apikey: chave, Authorization: `Bearer ${chave}` },
          body: JSON.stringify({ empresa_id: state?.empresaId, place_id: r.place_id }),
        })
        const g = await resp.json()
        if (g?.ok) {
          const pt = g.partes ?? {}
          const cg = String(pt.cep ?? '').replace(/\D/g, '')
          setForm(prev => ({
            ...prev,
            rua: pt.rua || r.logradouro || prev.rua,
            numero: pt.numero || prev.numero,
            bairro: pt.bairro || prev.bairro,
            cidade: pt.cidade || prev.cidade || '',
            estado: pt.estado || prev.estado || '',
            cep: cg.length === 8 ? `${cg.slice(0, 5)}-${cg.slice(5)}` : prev.cep,
          }))
          if (pt.estado) carregarCidades(pt.estado, pt.cidade)
          if (Number.isFinite(g.lat) && Number.isFinite(g.lng)) {
            const ponto = { lat: g.lat, lng: g.lng }
            pontoEnderecoRef.current = ponto
            if (!pinManualRef.current) setCoordCliente(ponto)
          }
          return
        }
      } catch { /* sem a funcao: fica o que ele digitou */ }
      setForm(prev => ({ ...prev, rua: r.logradouro || prev.rua }))
      return
    }
    const cepNum = String(r.cep ?? '').replace(/\D/g, '')
    setForm(prev => ({
      ...prev,
      rua: r.logradouro || prev.rua,
      bairro: r.bairro || prev.bairro,
      cep: cepNum.length === 8 ? `${cepNum.slice(0, 5)}-${cepNum.slice(5)}` : prev.cep,
      // A rua escolhida manda na cidade: a busca varre o estado todo, e rua de
      // outra cidade com a cidade da loja gravada daria um endereço que não existe.
      cidade: r.localidade || prev.cidade || '',
      estado: r.uf || prev.estado || '',
    }))
    setRuaSugestoes([])
    setRuaAberta(false)
    // A lista de cidades é carregada pelo IBGE quando o cliente troca o estado
    // no seletor. Aqui o estado foi preenchido por baixo, então é preciso pedir
    // a lista na mão — senão a cidade fica escolhida no formulário e o seletor
    // aparece vazio, como se ele tivesse esquecido de preencher.
    const uf = r.uf || form.estado || lojaEndereco?.estado
    const cid = r.localidade || form.cidade || lojaEndereco?.cidade
    if (uf) carregarCidades(uf, cid)
    // Foi o cliente que escolheu: o pino pode ser recalculado por este endereço.
    //
    // E o pino VELHO cai junto. Escolher a rua pela lista mexia no endereço sem
    // passar pelo `set()`, então a coordenada da casa anterior continuava
    // valendo: o mapa mostrava um lugar e a taxa era cobrada de outro. Foi o
    // que apareceu no teste de 06/09/2026 — endereço em São Gonçalo do
    // Amarante, pino em Potengi, R$ 3,00 escrito no mapa e R$ 4,00 no resumo
    // do pedido.
    pinManualRef.current = false
    setCoordCliente(null)
  }

  function handleCepChange(e) {
    const v = e.target.value.replace(/\D/g, '').slice(0, 8)
    const fmt2 = v.length > 5 ? `${v.slice(0, 5)}-${v.slice(5)}` : v
    set('cep', fmt2)
    setErroCep(null)
    if (v.length === 8) buscarCep(v)
  }

  async function buscarCep(numeros) {
    setBuscandoCep(true)
    try {
      const res = await fetch(`https://viacep.com.br/ws/${numeros}/json/`)
      const data = await res.json()
      if (data.erro) { setErroCep('CEP não encontrado.'); setCepInfo(null); return }
      set('rua', data.logradouro || '')
      set('bairro', data.bairro || '')
      setCepInfo({ cep: numeros, rua: data.logradouro || '', bairro: data.bairro || '' })
      if (data.uf) {
        set('estado', data.uf)
        await carregarCidades(data.uf, data.localidade || '')
      }
    } catch {
      setErroCep('Erro ao buscar CEP.')
    } finally {
      setBuscandoCep(false)
    }
  }

  // Rede de segurança (CDBom, 24/11/2026): cliente com estado preenchido e o
  // seletor de cidade com SÓ o "Selecione a cidade" — lista vazia, sem estar
  // carregando e sem ter virado texto livre. Por qualquer caminho que o estado
  // chegue preenchido sem a lista ter sido pedida, aqui ela é pedida; e
  // carregarCidades sempre termina com a lista cheia ou com o campo livre.
  useEffect(() => {
    if (form.estado && !cidades.length && !loadingCidades && !cidadeLivre) {
      carregarCidades(form.estado, form.cidade)
    }
  }, [form.estado, cidades.length, loadingCidades, cidadeLivre])

  async function handleEstadoChange(uf) {
    set('estado', uf)
    set('cidade', '')
    setCidades([])
    setCidadeLivre(false)
    if (uf) await carregarCidades(uf)
  }

  function validate() {
    const e = {}
    if (!form.nome.trim()) e.nome = 'Nome obrigatório'
    if (form.telefone.replace(/\D/g, '').length < 10) e.telefone = 'Telefone inválido'
    if (emiteNota && querNota && !documentoValido(documento)) {
      e.documento = 'Confira o CPF (11 números) ou CNPJ (14 números), ou marque "Não"'
    }
    if (tipo === 'entrega') {
      if (!form.rua.trim()) e.rua = 'Rua obrigatória'
      if (!form.numero.trim()) e.numero = 'Número obrigatório'
      if (!form.estado) e.estado = 'Estado obrigatório'
      if (!form.cidade) e.cidade = 'Cidade obrigatória'
      if (!form.bairro.trim()) e.bairro = 'Bairro obrigatório'
    }
    if (formasEscolhidas.includes('dinheiro') && form.troco) {
      const val = parseFloat(form.troco.replace(',', '.'))
      if (isNaN(val) || val < valorDinheiro) e.troco = `Valor deve ser maior que R$ ${fmt(valorDinheiro)}`
    }
    if (dividindo && (!(base1 > 0) || !(base2 > 0))) {
      e.divisao = `Digite quanto vai no ${NOME_PAG[form.pagamento] ?? form.pagamento} — tem que ser menos que R$ ${fmt(baseDividir)}`
    }
    return e
  }

  // Celular, passos da ENTREGA: 0 dados · 1 rua · 2 mapa (pino) · 3 conferir o
  // endereço + número · 4 pagamento · 5 resumo. Na retirada pula o 2 e o 3.
  const SEQ_PASSOS = tipo === 'entrega' ? [0, 1, 2, 3, 4, 5] : [0, 1, 4, 5]
  const CAMPOS_PASSO = {
    0: ['telefone', 'nome'],
    1: ['rua', 'estado', 'cidade', 'bairro'],
    3: ['numero'],
    4: ['troco', 'divisao', 'documento'],
  }
  function passoDoErro(errs) {
    for (const p of SEQ_PASSOS) {
      if ((CAMPOS_PASSO[p] ?? []).some(k => errs[k])) return p
    }
    return 0
  }

  function proximoPasso() {
    // Pergunta do WhatsApp aberta: responde antes de andar, senão o "Finalizar"
    // devolve a pessoa pra cá e ela fica em círculo.
    if (passo === 0 && telDuvida) {
      document.querySelector('[data-tel-duvida]')?.scrollIntoView({ behavior: 'smooth', block: 'center' })
      return
    }
    const errs = validate()
    const meus = (CAMPOS_PASSO[passo] ?? []).filter(k => errs[k])
    if (meus.length > 0) {
      setErrors(prev => ({ ...prev, ...Object.fromEntries(meus.map(k => [k, errs[k]])) }))
      setTimeout(() => {
        document.querySelector('[data-field-error]')?.scrollIntoView({ behavior: 'smooth', block: 'center' })
      }, 50)
      return
    }
    // Passo do mapa: sem pino não passa. Passando, o pino vira o oficial — digitar
    // o número depois não mexe mais nele.
    if (passo === 2) {
      const lojaTemMapa = !!(lojaEndereco?.latitude && lojaEndereco?.longitude)
      if (lojaTemMapa && (!coordCliente || (reconfirmar && !pinManualRef.current))) {
        setErroGlobal(reconfirmar
          ? 'Pra confirmar seu endereço, arraste o pino do mapa até onde você mora.'
          : 'Arraste o pino do mapa até a sua casa pra o entregador achar o endereço.')
        return
      }
      pinManualRef.current = true
    }
    setErroGlobal(null)
    const i = SEQ_PASSOS.indexOf(passo)
    setPasso(SEQ_PASSOS[Math.min(i + 1, SEQ_PASSOS.length - 1)])
    window.scrollTo({ top: 0 })
  }

  function voltarPasso() {
    const i = SEQ_PASSOS.indexOf(passo)
    setPasso(SEQ_PASSOS[Math.max(i - 1, 0)])
    setErroGlobal(null)
    window.scrollTo({ top: 0 })
  }

  // PEDIDO IGUAL EM SEGUIDA (CDBom, 06/11: a mesma sacola de 110 itens entrou 5
  // vezes em 8 segundos — a tela demorou, a cliente tocou de novo). A trava de
  // cima só segura enquanto o envio está no ar; quando ele termina, o toque
  // seguinte criava outro pedido. Agora o último pedido fica anotado no
  // aparelho (assinatura + id + hora) e, se vier um IGUAL em até 3 minutos, a
  // pessoa escolhe: ver o que já fez ou fazer outro mesmo.
  const [pedidoIgual, setPedidoIgual] = useState(null)   // { id } do pedido já feito
  const chaveRecente = `pedido_recente_${empresaId}`
  function assinaturaPedido() {
    const linhas = (itens ?? []).map(i => `${i.id}:${i.quantidade}:${(i.complementos ?? []).map(c => c?.nome).join('+')}`).sort().join('|')
    return `${String(form.telefone ?? '').replace(/\D/g, '')}#${Number(total).toFixed(2)}#${linhas}`
  }
  function anotarPedidoFeito(id) {
    try { localStorage.setItem(chaveRecente, JSON.stringify({ sig: assinaturaPedido(), id, ts: Date.now() })) } catch { /* ok */ }
  }
  function pedidoIgualRecente() {
    try {
      const r = JSON.parse(localStorage.getItem(chaveRecente) || 'null')
      if (r && r.id && r.sig === assinaturaPedido() && Date.now() - r.ts < 3 * 60 * 1000) return r
    } catch { /* ok */ }
    return null
  }

  async function handleSubmit(e, forcar = false) {
    e?.preventDefault?.()
    if (enviandoRef.current) return
    if (!forcar) {
      const igual = pedidoIgualRecente()
      if (igual) { setPedidoIgual({ id: igual.id }); return }
    }
    enviandoRef.current = true
    try {
      await enviarPedido()
    } finally {
      enviandoRef.current = false
    }
  }

  async function enviarPedido() {
    setErroGlobal(null)

    const errs = validate()
    if (Object.keys(errs).length > 0) {
      setErrors(errs)
      setPasso(passoDoErro(errs))
      setTimeout(() => {
        document.querySelector('[data-field-error]')?.scrollIntoView({ behavior: 'smooth', block: 'center' })
      }, 50)
      return
    }

    // Toda entrega precisa do ponto no mapa. Antes só era exigido quando a taxa
    // era por km; com taxa por bairro o cliente fechava sem marcar, e o entregador
    // ficava sem coordenada pra abrir no GPS (caso do pedido com endereço torto).
    // Só exige se a loja tem coordenada (senão o botão do mapa nem aparece e o
    // cliente ficaria travado sem como marcar).
    const lojaTemMapa = !!(lojaEndereco?.latitude && lojaEndereco?.longitude)
    // Cliente marcado pra reconfirmar (endereço estava errado) precisa marcar o pino
    // MANUALMENTE — a coordenada que o geocode acha sozinho não vale pra ele. Pros
    // demais clientes a condição extra é falsa, então o fluxo continua idêntico.
    const precisaPino = !coordCliente || (reconfirmar && !pinManualRef.current)
    if (tipo === 'entrega' && lojaTemMapa && precisaPino) {
      setErroGlobal(reconfirmar
        ? 'Pra confirmar seu endereço, arraste o pino do mapa até onde você mora.'
        : 'Arraste o pino do mapa até a sua casa pra o entregador achar o endereço.')
      // Celular: volta pro passo do mapa. PC: abre o mapa grande.
      if (window.matchMedia('(max-width: 899px)').matches) setPasso(2)
      else setMapaAberto(true)
      return
    }

    // Encomenda (mig 0452): sem o dia no calendário e sem PIX pra entrada o pedido
    // não sai. O banco confere tudo de novo (vaga, antecedência, mínimo, entrada).
    if (encomenda) {
      if (encSemPix) {
        setErroGlobal('Esta loja ainda não recebe a entrada da encomenda pelo PIX. Fale com a loja pelo WhatsApp.')
        window.scrollTo({ top: 0, behavior: 'smooth' })
        return
      }
      if (!agendadoPara) {
        setErroGlobal(encDia
          ? 'Escolha o horário da sua encomenda.'
          : 'Escolha o dia da sua encomenda no calendário.')
        setPasso(1)
        window.scrollTo({ top: 0, behavior: 'smooth' })
        return
      }
    }

    // Agendamento: sem dia e hora escolhidos o pedido não sai. Loja fechada é o
    // caso que mais importa — ali não existe "pra agora", e deixar passar criaria
    // um pedido pra uma cozinha que só abre daqui a quatro horas.
    if (agendaLigada && quando === 'agendado' && !agendadoPara) {
      setErroGlobal('Escolha o dia e o horário do seu pedido.')
      setPasso(1)
      window.scrollTo({ top: 0, behavior: 'smooth' })
      return
    }
    if (agendaLigada && !lojaAbertaAgora && !agendadoPara) {
      setErroGlobal('A loja está fechada agora — escolha um horário pra agendar seu pedido.')
      window.scrollTo({ top: 0, behavior: 'smooth' })
      return
    }
    // Loja fechada e sem agendamento: o pedido não entra. É a última trava —
    // o cliente pode ter aberto o cardápio ainda no horário e fechado depois.
    if (!agendaLigada && !lojaAbertaAgora && !agendadoPara) {
      setErroGlobal('A loja fechou agora e não está mais recebendo pedidos. Volte no próximo horário de funcionamento.')
      window.scrollTo({ top: 0, behavior: 'smooth' })
      return
    }

    // Pedido mínimo para entrega
    if (faltaMinimo) {
      setErroGlobal(`Pedido mínimo para entrega é R$ ${fmt(pedidoMinimo)}. Faltam R$ ${fmt(faltamParaMinimo)} em produtos${permiteRetirada ? ' (ou escolha Retirada)' : ''}.`)
      window.scrollTo({ top: 0, behavior: 'smooth' })
      return
    }

    // Bairro bloqueado (não entregamos)
    if (bairroBloqueado) {
      setErroGlobal(permiteRetirada
        ? 'Poxa, ainda não entregamos no seu bairro 😔. Você pode escolher Retirada, se disponível.'
        : 'Poxa, ainda não entregamos no seu bairro 😔.')
      window.scrollTo({ top: 0, behavior: 'smooth' })
      return
    }
    if (foraDoRaio) {
      setErroGlobal(`Poxa, seu endereço fica a ${distCliente.toFixed(1)} km e a loja entrega até ${String(raioLoja).replace('.', ',')} km 😔.`
        + (permiteRetirada ? ' Você pode escolher Retirada.' : ''))
      window.scrollTo({ top: 0, behavior: 'smooth' })
      return
    }

    // Última trava antes de gravar: pedido NUNCA sai com taxa chutada. O botão
    // já fica desabilitado, mas Enter no formulário passa por cima dele.
    if (taxaIndefinida) {
      setErroGlobal(calculandoEntrega
        ? 'Ainda estou calculando a taxa de entrega. Aguarde um instante ou recarregue a página.'
        : 'Marque seu endereço no mapa pra eu calcular a taxa de entrega.')
      window.scrollTo({ top: 0, behavior: 'smooth' })
      return
    }

    // Item de categoria que só vende em certo dia/horário (ex.: "Promoção de
    // Quarta"): a sacola pode ter vindo de ontem. Conferido de novo na hora de
    // gravar, com o dia de hoje (pedido #1497 da CDBom).
    const foraDoHorario = await itensForaDoHorario(supabase, empresaId, itens)
    if (foraDoHorario.length) {
      setErroGlobal(`Estes itens não estão à venda agora (a promoção é de outro dia ou horário): ${[...new Set(foraDoHorario)].join(', ')}. Toque em "Editar itens da sacola", tire eles e finalize de novo.`)
      window.scrollTo({ top: 0, behavior: 'smooth' })
      return
    }

    // O WhatsApp é mesmo dele? Cadastro achado pelo telefone em nome de OUTRA
    // pessoa (primeiro nome diferente) — quase sempre link copiado de outra
    // conversa. Sem perguntar, o pedido sai no número errado e o cadastro do
    // dono é sobrescrito.
    const primeiroNome = s => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '')
      .toLowerCase().trim().split(/\s+/)[0] || ''
    // Zebu, 07-08/12/2026: o link do robô leva o telefone de quem conversou
    // (?t=). A loja encaminhou esse mesmo link a 338 pessoas e todas pediram com
    // o número de uma só, que passou a receber os avisos dos pedidos dos outros.
    // Número que veio do link e que a pessoa não digitou pergunta antes — mas só
    // se ele NÃO tem cadastro na loja. Cliente já conhecido passa direto: quando a
    // pergunta valia pra todos, o cliente antigo voltava pro começo e não fechava
    // (Solar Gesso, 10/12). Link encaminhado de quem tem cadastro cai no
    // nomeDiferente, que continua valendo.
    const telTela = form.telefone.replace(/\D/g, '')
    const telLink = String(state?.telefone ?? '').replace(/\D/g, '')
    const veioDoLink = !nomeCadastro && telLink.length >= 10 && telTela === telLink && !telConfirmadoRef.current
    const nomeDiferente = nomeCadastro && !telConfirmadoRef.current
        && primeiroNome(form.nome) && primeiroNome(form.nome) !== primeiroNome(nomeCadastro)
    if (nomeDiferente || veioDoLink) {
      setTelDuvidaLink(!nomeDiferente)
      setTelDuvida(true)
      setPasso(0)
      setTimeout(() => {
        document.querySelector('[data-tel-duvida]')?.scrollIntoView({ behavior: 'smooth', block: 'center' })
      }, 50)
      return
    }

    setEnviando(true)

    // Cria/atualiza o cliente da loja (sem login, identificado pelo telefone)
    let clienteId = null
    try {
      const { data: cid } = await supabase.rpc('upsert_cliente_loja', {
        p_empresa_id:  empresaId,
        p_nome:        form.nome.trim(),
        p_telefone:    form.telefone,
        p_email:       form.email.trim(),
        p_cep:         form.cep,
        p_endereco:    form.rua.trim(),
        p_numero:      form.numero.trim(),
        p_complemento: form.complemento.trim(),
        p_bairro:      form.bairro.trim(),
        p_cidade:      form.cidade,
        p_estado:      form.estado,
        // Guarda o ponto no cadastro pro próximo pedido não geocodificar de novo.
        // `p_pin_manual` separa o que o cliente apontou do que o buscador chutou:
        // o banco só deixa o chute entrar quando não há pino apontado (mig 0160).
        p_lat:         tipo === 'entrega' ? (coordCliente?.lat ?? null) : null,
        p_lng:         tipo === 'entrega' ? (coordCliente?.lng ?? null) : null,
        p_pin_manual:  tipo === 'entrega' && !!coordCliente && pinManualRef.current,
      })
      clienteId = cid ?? null
    } catch { /* não bloqueia o pedido */ }

    // Chegou pelo link de alguém? Amarra o vínculo (mig 0176). O crédito dos
    // dois só cai quando ESTE pedido for entregue.
    await registrarIndicacao(clienteId)

    // Recado do bolo (nome, idade, tema) vai no começo das observações: o painel e
    // o cupom já imprimem esse campo.
    // O dia e a hora vão junto: é esse campo que sai no papel.
    const obsPedido = [
      encomenda && horaEncOk
        ? `🎂 ENCOMENDA ${encDia.split('-').reverse().join('/')} às ${horaEncTxt(encHora)}`
        : '',
      encomenda && recadoBolo.trim() ? `🎂 RECADO DO BOLO: ${recadoBolo.trim()}` : '',
      form.observacoes.trim(),
    ].filter(Boolean).join('\n') || null

    const itensPedido = itens.map(i => ({
      produto_id:    i.id,
      // Dobra as escolhas no nome (aparece no painel/cupom) + guarda estruturado.
      // No atacado a quantidade de cada sabor entra junto: "Dadá (500× Leite
      // condensado, 100× Uva)" — sem isso a comanda diria só quais sabores,
      // e quem monta não saberia quanto separar de cada um.
      nome:          i.complementos?.length
        ? `${i.nome} (${i.complementos.map(c =>
            (c?.absoluto || (Number(c.qtd) || 1) > 1) ? `${Number(c.qtd) || 1}× ${c.nome}` : c.nome).join(', ')})`
        : i.nome,
      quantidade:    i.quantidade,
      preco_unitario: i.preco,
      subtotal:      i.quantidade * i.preco,
      complementos:  i.complementos ?? [],
      // Recado do cliente pra ESTE item ("sem cebola"). O cupom e o card do
      // gestor já imprimem item.observacao.
      observacao:    (i.observacao ?? '').trim() || null,
    }))

    function lembrarCliente() {
      try {
        localStorage.removeItem(`sacola_${empresaId}`)
        localStorage.setItem(LS_CLIENTE, JSON.stringify({
          nome: form.nome.trim(), telefone: form.telefone, email: form.email.trim(),
          cep: form.cep, rua: form.rua.trim(), numero: form.numero.trim(),
          complemento: form.complemento.trim(), estado: form.estado, cidade: form.cidade, bairro: form.bairro.trim(),
        }))
        // O rascunho lembra endereço e nome pra próxima compra, mas a observação
        // é DESTE pedido: se ficasse, o pedido seguinte já abria com o recado
        // antigo e ele saía de novo na comanda (Zebu, 18/11).
        localStorage.setItem('fwc_checkout_draft', JSON.stringify({ form: { ...form, observacoes: '' }, tipo }))
      } catch { /* ok */ }
    }

    // Troco é da parte em DINHEIRO. Nas partes, vai junto da parte (o banco
    // copia pro troco_para do pedido, que as telas antigas leem).
    const trocoPara = formasEscolhidas.includes('dinheiro') && form.troco
      ? Math.round(parseFloat(form.troco.replace(',', '.')) * 100) / 100
      : null
    const pagamentosPedido = partesPag
      ? partesPag.map(p => (p.forma === 'dinheiro' && trocoPara ? { ...p, troco_para: trocoPara } : p))
      : null

    // ── PIX: gera o QR pelo create-pix-payment (cai na conta da loja, se conectada) ──
    // Dividido com PIX: o QR sai só com a parte do PIX; o resto é cobrado na entrega.
    if (formasEscolhidas.includes('pix')) {
      const pedidoPix = {
        empresa_id:   empresaId,
        empresa_nome: empresaNome,
        user_id:      userId ?? null,
        cliente_id:   clienteId,
        cliente_nome: form.nome.trim(),
        cliente_telefone: form.telefone,
        payer_email:  form.email.trim() || `${form.telefone.replace(/\D/g, '')}@lojaonline.app`,
        itens:        itensPedido,
        subtotal,
        taxa_entrega: taxaAplicada,
        frete_desconto: freteAbatido,
        cashback_usado: cashbackUsado,
        total,
        tipo_entrega: tipo,
        endereco_rua:         tipo === 'entrega' ? form.rua.trim() : null,
        endereco_numero:      tipo === 'entrega' ? form.numero.trim() : null,
        endereco_complemento: tipo === 'entrega' ? (form.complemento.trim() || null) : null,
        endereco_bairro:      tipo === 'entrega' ? form.bairro.trim() : null,
        endereco_cidade:      tipo === 'entrega' ? form.cidade : null,
        endereco_estado:      tipo === 'entrega' ? form.estado : null,
        // O CEP ia só pro cadastro do cliente e sumia do pedido — o entregador
        // ficava sem ele pra conferir endereço torto.
        endereco_cep:         tipo === 'entrega' ? (form.cep.trim() || null) : null,
        // COORDENADA do ponto de entrega (geocodificada ou pino no mapa). Já era
        // calculada pra taxa por km e jogada fora; o motoqueiro ficava dependendo
        // do Maps adivinhar o texto — e endereço torto derrubava a rota inteira.
        endereco_lat:         tipo === 'entrega' ? (coordCliente?.lat ?? null) : null,
        endereco_lng:         tipo === 'entrega' ? (coordCliente?.lng ?? null) : null,
        observacoes:  obsPedido,
        documento_nota: documentoNota || null,
        // Hora combinada. No PIX o cliente paga AGORA e a comida sai na hora
        // marcada — quem agenda já garantiu o lugar dele.
        agendado_para: agendadoPara,
        agendado_ate: agendadoAte,
        acrescimo: acrescimoPagamento,
        pagamentos: pagamentosPedido,
        troco_para: trocoPara,
      }
      let pixData = null, pixErr = null
      try {
        const res = await supabase.functions.invoke('create-pix-payment', { body: { pedido: pedidoPix } })
        pixData = res.data; pixErr = res.error
      } catch (err) { pixErr = err }
      setEnviando(false)
      if (pixErr || !pixData?.order_id || pixData?.error) {
        setErroGlobal(pixData?.error || 'Não consegui gerar o PIX agora. Tente dinheiro/cartão ou tente de novo.')
        return
      }
      // Guarda a sacola antes de apagar: se o PIX vencer, a tela do pedido
      // devolve ela e o cliente só finaliza de novo.
      try {
        Object.keys(localStorage).filter(k => k.startsWith('sacola_pix_')).forEach(k => localStorage.removeItem(k))
        localStorage.setItem(`sacola_pix_${pixData.order_id}`, JSON.stringify({
          sacola: localStorage.getItem(`sacola_${empresaId}`),
          rascunho: localStorage.getItem('fwc_checkout_draft'),
        }))
      } catch { /* ok */ }
      lembrarCliente()
      registrarPedido(pixData.order_id, empresaId)
      anotarPedidoFeito(pixData.order_id)
      navigate(`/pedido/${pixData.order_id}`, { replace: true })
      return
    }

    // ── Dinheiro / Cartão: insere o pedido direto ──
    const { data, error } = await supabase
      .from('pedidos_delivery')
      .insert({
        empresa_id:           empresaId,
        user_id:              userId ?? null,
        cliente_id:           clienteId,
        cliente_nome:         form.nome.trim(),
        cliente_telefone:     form.telefone,
        endereco_rua:         tipo === 'entrega' ? form.rua.trim() : null,
        endereco_numero:      tipo === 'entrega' ? form.numero.trim() : null,
        endereco_complemento: tipo === 'entrega' ? (form.complemento.trim() || null) : null,
        endereco_estado:      tipo === 'entrega' ? form.estado : null,
        endereco_cidade:      tipo === 'entrega' ? form.cidade : null,
        endereco_bairro:      tipo === 'entrega' ? form.bairro.trim() : null,
        endereco_cep:         tipo === 'entrega' ? (form.cep.trim() || null) : null,
        // Coordenada do ponto de entrega — ver comentário no payload do PIX.
        endereco_lat:         tipo === 'entrega' ? (coordCliente?.lat ?? null) : null,
        endereco_lng:         tipo === 'entrega' ? (coordCliente?.lng ?? null) : null,
        tipo_entrega:         tipo,
        origem: window.Capacitor?.isNativePlatform?.() ? 'app' : 'cardapio',
        itens: itensPedido,
        subtotal,
        taxa_entrega:   taxaAplicada,
        frete_desconto: freteAbatido,
        cashback_usado: cashbackUsado,
        total,
        forma_pagamento: pagamentosPedido ? 'dividido' : form.pagamento,
        pagamentos: pagamentosPedido,
        troco_para: trocoPara,
        observacoes: obsPedido,
        ...(documentoNota ? { documento_nota: documentoNota } : {}),
        agendado_para: agendadoPara,
        agendado_ate: agendadoAte,
        acrescimo: acrescimoPagamento,
      })
      .select('id')
      .single()

    setEnviando(false)

    if (error) {
      // A trava do banco (mig 0367) recusou item de categoria fora do dia/horário.
      setErroGlobal(/ENCOMENDA:/.test(error.message || '')
        ? String(error.message).replace(/^.*ENCOMENDA:\s*/, '')
        : /ITEM_FORA_DO_HORARIO/.test(error.message || '')
        ? 'Algum item da sua sacola não está à venda agora (a promoção é de outro dia ou horário). Toque em "Editar itens da sacola", tire e finalize de novo.'
        : error.message)
      window.scrollTo({ top: 0, behavior: 'smooth' })
      return
    }

    lembrarCliente()
    // Degrau 4: fechou. Quem chega aqui saiu do funil pela porta certa.
    marcarEtapa(empresaId, 'pedido', state?.subtotal ?? null)
    registrarPedido(data.id, empresaId)
    anotarPedidoFeito(data.id)
    navigate(`/pedido/${data.id}`, { replace: true })
  }

  return (
    <div className="dco-root" data-tema={tema}>
      {pedidoIgual && (
        <div role="dialog" aria-modal="true"
          style={{ position: 'fixed', inset: 0, zIndex: 5000, background: 'rgba(0,0,0,.6)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 20 }}>
          <div style={{ width: '100%', maxWidth: 380, background: '#fff', color: '#111', borderRadius: 16, padding: 20, boxSizing: 'border-box' }}>
            <div style={{ fontSize: 18, fontWeight: 800, marginBottom: 6 }}>Você acabou de fazer um pedido igual</div>
            <div style={{ fontSize: 14, lineHeight: 1.5, opacity: .8, marginBottom: 16 }}>
              Já enviamos esse mesmo pedido há poucos instantes. Quer acompanhar o que já fez ou enviar outro?
            </div>
            <button type="button"
              onClick={() => { const id = pedidoIgual.id; setPedidoIgual(null); navigate(`/pedido/${id}`, { replace: true }) }}
              style={{ width: '100%', padding: '13px 0', borderRadius: 10, border: 'none', background: '#7c3aed', color: '#fff', fontWeight: 800, fontSize: 15, cursor: 'pointer', marginBottom: 8 }}>
              Ver o pedido que já fiz
            </button>
            <button type="button"
              onClick={() => { setPedidoIgual(null); handleSubmit(null, true) }}
              style={{ width: '100%', padding: '13px 0', borderRadius: 10, border: '1.5px solid #d1d5db', background: 'transparent', color: '#111', fontWeight: 700, fontSize: 15, cursor: 'pointer' }}>
              Fazer outro pedido igual
            </button>
          </div>
        </div>
      )}
      <header className="dco-header">
        <div className="dco-header-inner">
          <button className="dco-back-btn" onClick={() => navigate(-1)} aria-label="Voltar">
            <IconArrowLeft />
          </button>
          <span className="dco-logo">FWC</span>
          <span className="dco-header-divider" />
          <div>
            <span className="dco-header-title">Checkout</span>
            {empresaNome && <span className="dco-header-sub">{empresaNome}</span>}
          </div>
        </div>
      </header>

      <main className="dco-main">
        <form className="dco-form" onSubmit={handleSubmit} noValidate data-passo={passo}>
          <div className="dco-layout">
            <div className="dco-col-form">

              {/* Seus dados */}
              <section className="dco-section" data-p="0">
                <h2 className="dco-section-title">Seus dados</h2>
                <div className="dco-field-group">
                  {/* Telefone primeiro: se já é cliente, preenche o resto sozinho */}
                  <Field label="Telefone" required hint="Já pediu aqui? A gente preenche o resto pelo seu número" error={errors.telefone}>
                    <input
                      className={`dco-input${errors.telefone ? ' dco-input--error' : ''}`}
                      placeholder="(11) 99999-9999"
                      value={form.telefone}
                      onChange={e => {
                        set('telefone', fmtTelefone(e.target.value))
                        // Número novo: a confirmação e o dono antigo não valem mais.
                        telConfirmadoRef.current = false
                        setTelDuvida(false)
                        setTelDuvidaLink(false)
                        if (reconhecidoRef.current) {
                          reconhecidoRef.current = false
                          setReconhecido(false)
                          setNomeCadastro(null)
                        }
                      }}
                      inputMode="tel"
                      autoFocus
                      data-field-error={errors.telefone ? true : undefined}
                    />
                  </Field>
                  {telDuvida && (
                    <div data-tel-duvida style={{
                      margin: '-4px 0 4px', padding: '11px 12px', borderRadius: 10,
                      background: 'rgba(245,158,11,.12)', border: '1px solid rgba(245,158,11,.45)',
                      fontSize: 13.5, lineHeight: 1.45,
                    }}>
                      <div style={{ fontWeight: 700, marginBottom: 4 }}>⚠️ Esse WhatsApp é seu?</div>
                      <div style={{ opacity: .85 }}>
                        {telDuvidaLink
                          ? <>O número <strong>{form.telefone}</strong> veio preenchido pelo link que você abriu.
                              Os avisos do pedido (confirmação, saída pra entrega) vão pra esse WhatsApp. É o seu?</>
                          : <>O número <strong>{form.telefone}</strong> já está cadastrado aqui em nome de outra
                              pessoa. Os avisos do pedido vão pra esse WhatsApp.</>}
                      </div>
                      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 10 }}>
                        <button type="button"
                          style={{ flex: '1 1 150px', padding: '9px 10px', borderRadius: 9, border: '1px solid rgba(245,158,11,.6)', background: 'transparent', color: 'inherit', fontWeight: 700, cursor: 'pointer' }}
                          onClick={() => {
                            // Limpa e manda digitar o dele. O cadastro reconhece de novo pelo número novo.
                            set('telefone', '')
                            setTelDuvida(false)
                            reconhecidoRef.current = false
                            setReconhecido(false)
                            setNomeCadastro(null)
                            setTimeout(() => document.querySelector('input[inputmode="tel"]')?.focus(), 30)
                          }}>
                          Não, vou pôr o meu
                        </button>
                        <button type="button"
                          style={{ flex: '1 1 150px', padding: '9px 10px', borderRadius: 9, border: 'none', background: '#f59e0b', color: '#1a1300', fontWeight: 800, cursor: 'pointer' }}
                          onClick={e => {
                            telConfirmadoRef.current = true
                            setTelDuvida(false)
                            // Número é dele, mas o endereço do cadastro é de OUTRA pessoa:
                            // não vale. Só limpa se a tela ainda mostra o endereço do
                            // cadastro (se ele já digitou o dele, fica).
                            if (!telDuvidaLink && enderecoCadastroRef.current && chaveEndereco(form) === enderecoCadastroRef.current) {
                              setForm(prev => ({ ...prev, cep: '', rua: '', numero: '', complemento: '', bairro: '' }))
                              setPinSalvo(null)
                              setCoordCliente(null)
                              pinManualRef.current = false
                              setPasso(1)
                              setErroGlobal('Esse número tinha o endereço de outra pessoa. Informe o seu endereço de entrega.')
                              window.scrollTo({ top: 0, behavior: 'smooth' })
                              return
                            }
                            e.currentTarget.closest('form')?.requestSubmit()
                          }}>
                          É meu, pode seguir
                        </button>
                      </div>
                    </div>
                  )}
                  {reconhecido && (
                    <div style={{
                      margin: '-4px 0 4px', padding: '9px 12px', borderRadius: 10,
                      background: 'rgba(16,185,129,.12)', border: '1px solid rgba(16,185,129,.35)',
                      color: '#34d399', fontSize: 13.5, fontWeight: 600,
                    }}>
                      ✓ Encontramos seu cadastro! Confira os dados abaixo.
                    </div>
                  )}
                  <Field label="Nome completo" required error={errors.nome}>
                    <input
                      className={`dco-input${errors.nome ? ' dco-input--error' : ''}`}
                      placeholder="João da Silva"
                      value={form.nome}
                      onChange={e => set('nome', e.target.value)}
                      data-field-error={errors.nome ? true : undefined}
                    />
                  </Field>
                  <Field label="E-mail" hint="Opcional">
                    <input
                      className="dco-input"
                      type="email"
                      placeholder="voce@email.com"
                      value={form.email}
                      onChange={e => set('email', e.target.value)}
                      inputMode="email"
                    />
                  </Field>
                </div>
              </section>

              {/* Tipo: entrega ou retirada.
                  Loja que desligou a retirada nas configurações só mostra entrega.
                  Loja que desligou a ENTREGA (bar que só atende no balcão) some
                  com os dois botões — não há o que escolher — mas a seção fica,
                  porque é dentro dela que aparece o endereço pra retirar. */}
              {(permiteRetirada || permiteEntrega) && (
              <section className="dco-section" data-p="1">
                <h2 className="dco-section-title">
                  {permiteEntrega ? 'Como você quer receber?' : 'Retirada na loja'}
                </h2>
                {permiteRetirada && permiteEntrega && (
                <div className="dco-payment-row">
                  <button type="button"
                    className={`dco-pay-btn${tipo === 'entrega' ? ' dco-pay-btn--active' : ''}`}
                    onClick={() => setTipo('entrega')}>
                    <span>🛵 Entrega</span>
                    {tipo === 'entrega' && <span className="dco-pay-check"><IconCheck /></span>}
                  </button>
                  <button type="button"
                    className={`dco-pay-btn${tipo === 'retirada' ? ' dco-pay-btn--active' : ''}`}
                    onClick={() => setTipo('retirada')}>
                    <span>🏬 Retirar na loja</span>
                    {tipo === 'retirada' && <span className="dco-pay-check"><IconCheck /></span>}
                  </button>
                </div>
                )}
                {tipo === 'retirada' && (
                  <div style={{
                    marginTop: 12, padding: '12px 14px', borderRadius: 10,
                    background: 'rgba(124,58,237,.1)', border: '1px solid rgba(124,58,237,.3)',
                    fontSize: 13.5, color: 'var(--text, #fff)', lineHeight: 1.5,
                  }}>
                    <strong>Você vai retirar na loja</strong> — sem taxa de entrega.
                    {lojaEndereco && (lojaEndereco.endereco || lojaEndereco.cidade) && (
                      <div style={{ marginTop: 4, opacity: .85 }}>
                        {/* Com o NÚMERO: "Rua Santo Antônio, Golandim" manda o
                            cliente pra rua toda e ele liga pra loja perguntar. */}
                        📍 {[
                          [lojaEndereco.endereco, lojaEndereco.numero].filter(Boolean).join(', '),
                          lojaEndereco.bairro,
                          lojaEndereco.cidade,
                        ].filter(Boolean).join(' — ')}
                      </div>
                    )}
                  </div>
                )}
              </section>
              )}

              {/* Quando o cliente quer — só aparece na loja que ligou o
                  agendamento. Fechada, "pra agora" nem existe: o único caminho
                  é escolher dia e hora dentro da grade da loja. */}
              {encomenda && (
              <section className="dco-section" data-p="1">
                <h2 className="dco-section-title">Dia da encomenda</h2>
                <p style={{ fontSize: 13.5, lineHeight: 1.5, margin: '0 0 10px', opacity: .85 }}>
                  Encomendas precisam de pelo menos <strong>{antecedenciaEnc} dias</strong> de antecedência.
                  Toque num dia <strong style={{ color: '#22c55e' }}>verde</strong> para escolher.
                </p>
                {Object.keys(encAgenda).length === 0 && (
                  <p style={{ fontSize: 13.5, color: '#eab308', margin: '0 0 10px' }}>
                    A loja ainda não liberou dias para encomenda. Fale com ela pelo WhatsApp.
                  </p>
                )}
                <CalendarioEncomenda
                  inicio={primeiroDiaEnc}
                  info={infoDiaEnc}
                  clicavel={diaEncLivre}
                  selecionado={encDia}
                  onEscolher={setEncDia}
                  ultimoMes={6}
                />
                <div className="cal-enc-legenda">
                  <span><i style={{ background: 'rgba(34,197,94,.5)' }} />Livre</span>
                  <span><i style={{ background: 'rgba(239,68,68,.45)' }} />Lotado</span>
                  <span><i style={{ background: 'rgba(127,127,127,.4)' }} />Sem encomenda</span>
                </div>
                {encDia && horasEnc.length > 0 && (
                  <div style={{ marginTop: 14 }}>
                    <div style={{ fontSize: 13.5, fontWeight: 700, marginBottom: 8 }}>
                      {tipo === 'entrega' ? 'Horário da entrega' : 'Horário da retirada'}
                    </div>
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(74px, 1fr))', gap: 8 }}>
                      {horasEnc.map(h => (
                        <button
                          key={h}
                          type="button"
                          aria-pressed={encHora === h}
                          onClick={() => setEncHora(h)}
                          style={{
                            padding: '11px 0', borderRadius: 10, cursor: 'pointer',
                            fontSize: 14, fontWeight: 700,
                            border: `1px solid ${encHora === h ? '#7c3aed' : 'rgba(124,58,237,.3)'}`,
                            background: encHora === h ? '#7c3aed' : 'transparent',
                            color: encHora === h ? '#fff' : 'inherit',
                          }}
                        >
                          {horaEncTxt(h)}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
                {encDia && (
                  <div style={{
                    marginTop: 12, padding: '12px 14px', borderRadius: 10,
                    background: 'rgba(124,58,237,.1)', border: '1px solid rgba(124,58,237,.3)',
                    fontSize: 13.5, lineHeight: 1.5,
                  }}>
                    🎂 Sua encomenda é para <strong>{encDia.split('-').reverse().join('/')}</strong>
                    {horaEncOk && <> às <strong>{horaEncTxt(encHora)}</strong></>}
                    {tipo === 'entrega' ? ' (entrega no dia).' : ' (retirada na loja no dia).'}
                  </div>
                )}
                <Field label="Recado para o bolo" hint="nome, idade, tema... (opcional)">
                  <textarea
                    className="dco-textarea"
                    rows={2}
                    maxLength={300}
                    placeholder="Ex: Maria, 5 anos, tema Moana"
                    value={recadoBolo}
                    onChange={e => setRecadoBolo(e.target.value)}
                  />
                </Field>
              </section>
              )}

              {agendaLigada && !encomenda && (
              <section className="dco-section" data-p="1">
                <h2 className="dco-section-title">Quando você quer?</h2>
                {lojaEstavaAberta && (
                  <div className="dco-payment-row">
                    <button type="button"
                      className={`dco-pay-btn${quando === 'agora' ? ' dco-pay-btn--active' : ''}`}
                      onClick={() => setQuando('agora')}>
                      <span>⚡ Assim que possível</span>
                      {quando === 'agora' && <span className="dco-pay-check"><IconCheck /></span>}
                    </button>
                    <button type="button"
                      className={`dco-pay-btn${quando === 'agendado' ? ' dco-pay-btn--active' : ''}`}
                      onClick={() => setQuando('agendado')}
                      disabled={!diasAgenda.length}>
                      <span>🗓️ Agendar</span>
                      {quando === 'agendado' && <span className="dco-pay-check"><IconCheck /></span>}
                    </button>
                  </div>
                )}
                {quando === 'agendado' && (
                  diasAgenda.length === 0 ? (
                    <p style={{ fontSize: 13.5, color: 'var(--dl-text-muted, #9aa0b5)', margin: '10px 0 0' }}>
                      Não tem horário livre pra agendar agora. Tente mais tarde.
                    </p>
                  ) : (
                    <div style={{ marginTop: 12 }}>
                      <label className="dco-label">Dia</label>
                      <div className="dco-ag-chips">
                        {diasAgenda.map(d => (
                          <button key={d.ymd} type="button"
                            className={`dco-ag-chip${agDia === d.ymd ? ' dco-ag-chip--active' : ''}`}
                            onClick={() => { setAgDia(d.ymd); setAgHora(d.horarios[0]) }}>
                            {d.rotulo}
                          </button>
                        ))}
                      </div>
                      <label className="dco-label" style={{ marginTop: 12 }}>Horário da entrega</label>
                      <div className="dco-ag-chips">
                        {faixasDoDia.map(f => (
                          <button key={f.i} type="button"
                            className={`dco-ag-chip${agHora === f.i && !f.cheia ? ' dco-ag-chip--active' : ''}`}
                            onClick={() => !f.cheia && setAgHora(f.i)}
                            disabled={f.cheia}
                            title={f.cheia ? 'Esgotado pra esse dia' : undefined}
                            style={f.cheia ? { opacity: .45, cursor: 'not-allowed', textDecoration: 'line-through' } : undefined}>
                            {f.rotulo}{f.cheia ? ' · esgotado' : ''}
                          </button>
                        ))}
                      </div>
                      {agendadoPara && (
                        <div style={{
                          marginTop: 12, padding: '12px 14px', borderRadius: 10,
                          background: 'rgba(124,58,237,.1)', border: '1px solid rgba(124,58,237,.3)',
                          fontSize: 13.5, lineHeight: 1.5,
                        }}>
                          🗓️ Seu pedido fica agendado para <strong>{rotuloAgendado(agendadoPara, { comData: true, ate: agendadoAte })}</strong>
                          {tipo === 'entrega' ? ' — é a janela em que a loja entrega.' : ' — é a janela pra retirar.'}
                        </div>
                      )}
                      {faixasDoDia.length > 0 && faixasDoDia.every(f => f.cheia) && (
                        <p style={{ fontSize: 13, color: '#eab308', margin: '10px 0 0' }}>
                          Todos os horários desse dia já encheram. Escolha outro dia.
                        </p>
                      )}
                    </div>
                  )
                )}
              </section>
              )}

              {/* Endereço (só na entrega) */}
              {tipo === 'entrega' && (
              <>
              <section className="dco-section" data-p="1">
                <h2 className="dco-section-title">Endereço de entrega</h2>
                <div className="dco-field-group">

                  {/* Rua — agora é a PORTA DE ENTRADA do endereço, com busca
                      pelo nome. O CEP desceu pro fim: quem não sabia travava
                      logo na primeira linha e ia embora. */}
                  <Field label="Rua / Av." required error={errors.rua}
                    hint="digite o nome e escolha na lista">
                    <div style={{ position: 'relative' }}>
                      <input
                        className={`dco-input${errors.rua ? ' dco-input--error' : ''}`}
                        placeholder="Ex: Santo Antônio"
                        value={form.rua}
                        onChange={e => { set('rua', e.target.value); setRuaAberta(true) }}
                        onFocus={() => setRuaAberta(true)}
                        autoComplete="off"
                        data-field-error={errors.rua ? true : undefined}
                      />
                      {ruaBuscando && (
                        <span style={{ position: 'absolute', right: 10, top: '50%', transform: 'translateY(-50%)', fontSize: 12, color: 'var(--text-muted, #888)' }}>
                          Buscando...
                        </span>
                      )}
                      {ruaNaoAchou && !ruaBuscando && form.rua.trim().length >= 3 && (
                        <div style={{
                          marginTop: 8, padding: '10px 12px', borderRadius: 10,
                          background: 'rgba(234,179,8,.10)', border: '1px solid rgba(234,179,8,.45)',
                        }}>
                          <div style={{ fontSize: 12.5, lineHeight: 1.5, color: 'var(--text, #222)' }}>
                            Procurei em <strong>{form.estado || lojaEndereco?.estado}</strong> inteiro
                            {' '}e não achei essa rua. Confere o nome, ou informe o CEP aqui
                            {' '}que eu preencho tudo:
                          </div>
                          <input
                            className="dco-input"
                            style={{ marginTop: 8 }}
                            placeholder="CEP: 00000-000"
                            value={form.cep}
                            onChange={handleCepChange}
                            inputMode="numeric"
                            maxLength={9}
                          />
                          {erroCep && <span className="dco-field-error">{erroCep}</span>}
                          <div style={{ fontSize: 11.5, marginTop: 6, color: 'var(--text-muted, #888)' }}>
                            Pode escrever o nome da rua à mão também — só confira o bairro e a cidade.
                          </div>
                        </div>
                      )}

                      {ruaAberta && ruaSugestoes.length > 0 && (
                        <>
                          {/* Toque fora fecha a lista. */}
                          <div onClick={() => setRuaAberta(false)}
                            style={{ position: 'fixed', inset: 0, zIndex: 40 }} />
                          <div className="dco-rua-lista">
                            {ruaSugestoes.map(r => (
                              <button key={r.place_id || `${r.cep}-${r.logradouro}`} type="button"
                                onClick={() => escolherRua(r)}>
                                <strong>{r.logradouro}</strong>
                                <span>{[r.bairro, r.localidade].filter(Boolean).join(' · ')}</span>
                              </button>
                            ))}
                          </div>
                        </>
                      )}
                    </div>
                    {/* Rua que o cadastro dos Correios não tem (loteamento novo,
                        nome popular) existe muito no interior. Sem este aviso o
                        cliente acha que o sistema recusou o endereço dele. */}
                    {tipo === 'entrega' && !ruaBuscando && form.rua.trim().length >= 4 && ruaSugestoes.length === 0 && (
                      <span style={{ fontSize: 12, color: 'var(--dco-muted)', marginTop: 4, display: 'block', lineHeight: 1.45 }}>
                        Não achou na lista? Escreva o nome do jeito que você conhece e siga —
                        o que vale pra entrega é o <strong>pino no mapa</strong>, ali embaixo.
                      </span>
                    )}
                  </Field>

                  {/* CEP — atalho pra quem sabe, não porta de entrada. No celular
                      some: a caixa amarela acima já pede o CEP quando a rua não
                      é achada, e um campo sempre aberto só polui a tela. */}
                  <div className="dco-so-pc">
                  <Field label="CEP" hint="opcional — se souber, preenche tudo de uma vez">
                    <div style={{ position: 'relative' }}>
                      <input
                        className="dco-input"
                        placeholder="00000-000"
                        value={form.cep}
                        onChange={handleCepChange}
                        inputMode="numeric"
                        maxLength={9}
                      />
                      {buscandoCep && (
                        <span style={{ position: 'absolute', right: 10, top: '50%', transform: 'translateY(-50%)', fontSize: 12, color: 'var(--text-muted, #888)' }}>
                          Buscando...
                        </span>
                      )}
                    </div>
                    {erroCep && <span className="dco-field-error">{erroCep}</span>}
                  </Field>
                  </div>

                  {/* Aviso quando a rua/bairro não batem com o CEP digitado */}
                  {cepDivergente && (
                    <div style={{ marginTop: -4, marginBottom: 4, padding: '9px 11px', borderRadius: 10,
                      border: '1px solid #eab308', background: 'rgba(234,179,8,.1)', fontSize: 12.5, color: '#a16207', lineHeight: 1.4 }}>
                      ⚠️ Esse CEP é de{cepDivergente.rua ? ` ${cepDivergente.rua},` : ''}
                      {cepDivergente.bairro ? ` bairro ${cepDivergente.bairro}` : ''}. Confere se o endereço está certo.
                    </div>
                  )}

                  {/* Estado */}
                  <Field label="Estado" required error={errors.estado}>
                    <select
                      className={`dco-input dco-select${errors.estado ? ' dco-input--error' : ''}`}
                      value={form.estado}
                      onChange={e => handleEstadoChange(e.target.value)}
                      data-field-error={errors.estado ? true : undefined}
                    >
                      <option value="">Selecione o estado</option>
                      {ESTADOS_BR.map(({ uf, nome }) => (
                        <option key={uf} value={uf}>{nome} ({uf})</option>
                      ))}
                    </select>
                  </Field>

                  {/* Cidade — lista quando o IBGE responde, campo de texto quando não.
                      No celular só aparece se estiver vazia: preenchida, vai no
                      resumo do passo de conferir (tela mais limpa). */}
                  <div className={form.cidade ? 'dco-so-pc' : undefined}>
                  <Field label="Cidade" required error={errors.cidade}>
                    {cidadeLivre && !loadingCidades ? (
                      <>
                        <input
                          className={`dco-input${errors.cidade ? ' dco-input--error' : ''}`}
                          placeholder="Digite a sua cidade"
                          value={form.cidade}
                          onChange={e => set('cidade', e.target.value)}
                          disabled={!form.estado}
                          data-field-error={errors.cidade ? true : undefined}
                        />
                        <button
                          type="button"
                          onClick={() => form.estado && carregarCidades(form.estado, form.cidade)}
                          style={{
                            marginTop: 6, background: 'none', border: 'none', padding: 0,
                            color: '#7c3aed', fontSize: 12.5, fontWeight: 700, cursor: 'pointer',
                            textDecoration: 'underline',
                          }}
                        >
                          Tentar carregar a lista de cidades de novo
                        </button>
                      </>
                    ) : (
                      <select
                        className={`dco-input dco-select${errors.cidade ? ' dco-input--error' : ''}`}
                        value={form.cidade}
                        onChange={e => set('cidade', e.target.value)}
                        disabled={!form.estado || loadingCidades}
                        data-field-error={errors.cidade ? true : undefined}
                      >
                        <option value="">
                          {loadingCidades ? 'Carregando...' : form.estado ? 'Selecione a cidade' : 'Selecione o estado primeiro'}
                        </option>
                        {/* Cidade que veio do CEP mas não está na lista: sem
                            esta opção o seletor mostrava "Selecione a cidade"
                            com o formulário já preenchido — parecia em branco. */}
                        {form.cidade && !cidades.includes(form.cidade) && (
                          <option value={form.cidade}>{form.cidade}</option>
                        )}
                        {cidades.map(c => <option key={c} value={c}>{c}</option>)}
                      </select>
                    )}
                  </Field>
                  </div>

                  {/* BAIRRO QUE NAO CONFERE (25/10/2026)
                      Na carga de pinos, 37 clientes tinham rua e numero que o
                      mapa acha, mas num bairro diferente do cadastrado. Pode
                      ser erro de quem digitou, pode ser rua de divisa — por
                      isso o texto PEDE pra conferir, nao acusa de errado. Se a
                      gente disser "voce errou" pra quem acertou, na proxima vez
                      ele ignora o aviso que importa. */}
                  {reconfirmar && motivoReconfirmar === 'bairro' && (
                    <div style={{
                      gridColumn: '1 / -1', fontSize: 12.5, lineHeight: 1.5,
                      color: '#fca5a5', background: 'rgba(239,68,68,.12)',
                      border: '1px solid rgba(239,68,68,.45)', borderRadius: 8,
                      padding: '9px 11px', marginBottom: 8,
                    }}>
                      ⚠️ <strong>Confira o seu bairro.</strong> Não conseguimos confirmar o
                      bairro do seu endereço no mapa. Digite o nome da rua de novo e escolha o
                      bairro certo — assim a entrega chega sem erro e a taxa sai correta.
                    </div>
                  )}

                  {/* Bairro */}
                  <Field label="Bairro" required error={errors.bairro}>
                    <input
                      className={`dco-input${errors.bairro ? ' dco-input--error' : ''}`}
                      placeholder="Centro"
                      value={form.bairro}
                      onChange={e => set('bairro', e.target.value)}
                      data-field-error={errors.bairro ? true : undefined}
                    />
                  </Field>
                </div>
              </section>

              {/* Passo "conferir": o endereço como ficou (depois do pino, que
                  pode ter trocado a rua) + o número da casa, obrigatório. No PC
                  é só o número e o complemento, no meio do formulário. */}
              <section className="dco-section" data-p="3">
                <h2 className="dco-section-title dco-so-mobile">Confira seu endereço</h2>
                <div className="dco-field-group">
                  <div className="dco-so-mobile dco-confere">
                    {enderecoDoPino && (
                      <div style={{ marginBottom: 10, padding: '9px 11px', borderRadius: 10, border: '1px solid #eab308', background: 'rgba(234,179,8,.1)', fontSize: 12.5, lineHeight: 1.45, color: '#a16207' }}>
                        📍 O pino do mapa trocou a rua para <strong>{enderecoDoPino.rua}</strong>. Se não for a sua, toque em “Trocar rua”.
                      </div>
                    )}
                    <div className="dco-confere-card">
                      <strong>{form.rua || '—'}</strong>
                      <span>{[form.bairro, form.cidade && `${form.cidade}${form.estado ? ` - ${form.estado}` : ''}`, form.cep].filter(Boolean).join(' · ')}</span>
                    </div>
                    <div style={{ display: 'flex', gap: 8, marginTop: 8, flexWrap: 'wrap' }}>
                      <button type="button" className="dco-btn-voltar" style={{ padding: '8px 14px', fontSize: 13.5 }}
                        onClick={() => { setPasso(1); window.scrollTo({ top: 0 }) }}>Trocar rua</button>
                      <button type="button" className="dco-btn-voltar" style={{ padding: '8px 14px', fontSize: 13.5 }}
                        onClick={() => { setPasso(2); window.scrollTo({ top: 0 }) }}>Ajustar pino</button>
                    </div>
                  </div>
                  <div className="dco-row">
                    <Field label="Número" required error={errors.numero}>
                      <input
                        className={`dco-input${errors.numero ? ' dco-input--error' : ''}`}
                        placeholder="123"
                        value={form.numero}
                        onChange={e => set('numero', e.target.value)}
                        data-field-error={errors.numero ? true : undefined}
                      />
                    </Field>
                    <Field label="Complemento" hint="opcional">
                      <input
                        className="dco-input"
                        placeholder="Apto 4"
                        value={form.complemento}
                        onChange={e => set('complemento', e.target.value)}
                      />
                    </Field>
                  </div>
                </div>
              </section>

              <section className="dco-section" data-p="2">
                <h2 className="dco-section-title dco-so-mobile">Marque sua casa no mapa</h2>
                <div className="dco-field-group">
                  <div className="dco-so-mobile" style={{ fontSize: 13.5, lineHeight: 1.5, opacity: .85 }}>
                    Arraste o pino até a porta da sua casa e toque em <strong>Próximo</strong>.
                  </div>
                  {/* Localizador no mapa — ponto exato pra taxa certinha.
                      Fica ABERTO, não atrás de botão: mapa que precisa de clique
                      pra aparecer ninguém abre, e o entregador acaba indo pro
                      ponto que o buscador chutou. */}
                  {/* No celular só monta no passo do mapa: mapa iniciado dentro de
                      um bloco escondido (display:none) nasce com tamanho zero. */}
                  {lojaEndereco?.latitude && lojaEndereco?.longitude
                    && (passo === 2 || !window.matchMedia('(max-width: 899px)').matches) && (
                    <div className="dco-mapa-embutido" style={{ marginTop: 4 }}>
                      <MapaLocalizador
                        embutido
                        empresaIdMapa={state?.empresaId}
                        pelaRua={!!lojaEndereco?.taxa_pela_rua}
                        fatorRua={lojaEndereco?.fator_rua}
                        storeLat={lojaEndereco.latitude}
                        storeLng={lojaEndereco.longitude}
                        raioKm={lojaEndereco.raio_entrega_km}
                        taxas={lojaEndereco.taxas_entrega_km}
                        taxaBairro={bairroTaxaFixa ? (Number(cfgBairro.taxa) || 0) : null}
                        bairroBloqueado={bairroBloqueado}
                        autoLocalizar={tipo === 'entrega' && !pinSalvo}
                        initial={coordCliente}
                        endereco={{ rua: form.rua, numero: form.numero, bairro: form.bairro, cidade: form.cidade, estado: form.estado, cep: form.cep }}
                        exigeManual={reconfirmar}
                        onChange={pontoDoMapa}
                        onAmpliar={() => setMapaAberto(true)}
                      />
                      {/* O endereço mudou junto com o pino: a pessoa PRECISA
                          ver, senão o pedido sai numa rua que ela não escreveu
                          e ela só descobre quando o motoboy não chega. */}
                      {enderecoDoPino && (
                        <div style={{ marginTop: 6, fontSize: 12.5, color: '#eab308', lineHeight: 1.5 }}>
                          📍 Endereço atualizado pelo pino: <strong>{enderecoDoPino.rua}</strong>
                          {enderecoDoPino.bairro ? `, ${enderecoDoPino.bairro}` : ''}.
                          {' '}A entrega vai para onde o pino está — se não for aí, arraste até a sua casa.
                        </div>
                      )}
                      {!form.numero.trim() && (
                        <div className="dco-so-pc" style={{ marginTop: 6, fontSize: 12.5, color: '#eab308' }}>
                          ✏️ Digite o <strong>número da casa</strong> — é com ele que o mapa acha o ponto certo.
                        </div>
                      )}
                      {temFaixas && form.numero.trim() && (
                        <div style={{ marginTop: 6, fontSize: 12.5, color: taxaPendente && !calculandoEntrega ? '#eab308' : 'var(--text-muted,#9aa)' }}>
                          {calculandoEntrega ? '⏳ Calculando a entrega pelo caminho da moto...'
                            : taxaPendente ? '⚠️ Confira o pino no mapa — é ele que define a taxa de entrega.'
                            : `📏 Entrega calculada pela distância${pelaRua && rotaAtual?.km != null ? ` (${rotaAtual.km.toFixed(1).replace('.', ',')} km pela rua)` : ''}: R$ ${fmt(taxaCalculada)}`}
                        </div>
                      )}
                    </div>
                  )}

                </div>
              </section>
              </>
              )}

              {/* Pagamento */}
              <section className="dco-section" data-p="4">
                <h2 className="dco-section-title">Pagamento</h2>
                {/* Só as formas que a loja aceita (Minha Loja → Pagamento) */}
                {!encomenda && (<>
                <div className="dco-payment-row">
                  {formasLoja.includes('pix') && (
                    <button type="button"
                      className={`dco-pay-btn${form.pagamento === 'pix' ? ' dco-pay-btn--active' : ''}`}
                      onClick={() => set('pagamento', 'pix')}>
                      <IconPix />
                      <span>Pix</span>
                      {form.pagamento === 'pix' && <span className="dco-pay-check"><IconCheck /></span>}
                    </button>
                  )}
                  {formasLoja.includes('pix_entrega') && (
                    <button type="button"
                      className={`dco-pay-btn${form.pagamento === 'pix_entrega' ? ' dco-pay-btn--active' : ''}`}
                      onClick={() => set('pagamento', 'pix_entrega')}>
                      <IconPix />
                      <span>Pix na entrega</span>
                      {form.pagamento === 'pix_entrega' && <span className="dco-pay-check"><IconCheck /></span>}
                    </button>
                  )}
                  {formasLoja.includes('dinheiro') && (
                    <button type="button"
                      className={`dco-pay-btn${form.pagamento === 'dinheiro' ? ' dco-pay-btn--active' : ''}`}
                      onClick={() => set('pagamento', 'dinheiro')}>
                      <IconMoney />
                      <span>Dinheiro</span>
                      {form.pagamento === 'dinheiro' && <span className="dco-pay-check"><IconCheck /></span>}
                    </button>
                  )}
                  {/* Crédito e débito separados (mig 0223): cada um pode ter um
                      acréscimo próprio, que é o que a loja já cobra no balcão.
                      A loja que não separa continua com o "Cartão" de sempre. */}
                  {['credito', 'debito', 'cartao'].filter(f => formasLoja.includes(f)).map(f => {
                    const rotulo = f === 'credito' ? 'Crédito' : f === 'debito' ? 'Débito' : 'Cartão'
                    const pct = repassePct(lojaEndereco, f)
                    return (
                      <button key={f} type="button"
                        className={`dco-pay-btn${form.pagamento === f ? ' dco-pay-btn--active' : ''}`}
                        onClick={() => set('pagamento', f)}>
                        <IconCard />
                        <span>
                          {rotulo}
                          {pct > 0 && (
                            <span style={{ display: 'block', fontSize: 11, fontWeight: 600, opacity: .8 }}>
                              +{String(pct).replace('.', ',')}%
                            </span>
                          )}
                        </span>
                        {form.pagamento === f && <span className="dco-pay-check"><IconCheck /></span>}
                      </button>
                    )
                  })}
                  {/* Vale-refeição / alimentação (mig 0388): só aparece se a loja ligou. Passa
                      na maquininha na entrega, como o cartão. */}
                  {FORMAS_VALE.filter(v => formasLoja.includes(v.value)).map(v => (
                    <button key={v.value} type="button"
                      className={`dco-pay-btn${form.pagamento === v.value ? ' dco-pay-btn--active' : ''}`}
                      onClick={() => set('pagamento', v.value)}>
                      <IconCard />
                      <span>{v.label}</span>
                      {form.pagamento === v.value && <span className="dco-pay-check"><IconCheck /></span>}
                    </button>
                  ))}
                </div>
                {/* Duas formas: quanto vai na escolhida acima, e o resto em qual. */}
                {formasLoja.length >= 2 && (
                  <label style={{
                    display: 'flex', alignItems: 'center', gap: 10, marginTop: 12, cursor: 'pointer',
                    fontSize: 14, fontWeight: 600, userSelect: 'none', flexWrap: 'wrap',
                  }}>
                    <input type="checkbox" checked={dividir} style={{ width: 18, height: 18, accentColor: '#7c3aed' }}
                      onChange={e => {
                        const on = e.target.checked
                        setDividir(on)
                        setErrors(prev => ({ ...prev, divisao: undefined }))
                        if (on) {
                          if (!forma2 || forma2 === form.pagamento) setForma2(formasLoja.find(f => f !== form.pagamento) ?? '')
                          if (!valor1 && baseDividir > 0) setValor1(fmt(Math.floor(baseDividir / 2)))
                        }
                      }} />
                    Pagar com duas formas <span style={{ fontWeight: 400, opacity: .75 }}>(ex.: parte no dinheiro, parte no PIX)</span>
                  </label>
                )}
                {dividir && formasLoja.length >= 2 && (
                  <div style={{
                    marginTop: 10, padding: '12px', borderRadius: 12,
                    border: `1px solid ${errors.divisao ? '#dc2626' : 'rgba(124,58,237,.45)'}`, background: 'rgba(124,58,237,.07)',
                  }} data-field-error={errors.divisao ? true : undefined}>
                    <div style={{ fontSize: 13.5, fontWeight: 700, marginBottom: 6 }}>
                      Quanto vai no <span style={{ color: '#a78bfa' }}>{NOME_PAG[form.pagamento] ?? form.pagamento}</span>?
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <span style={{ fontWeight: 700 }}>R$</span>
                      <input
                        className={`dco-input${errors.divisao ? ' dco-input--error' : ''}`}
                        style={{ flex: 1 }}
                        inputMode="decimal"
                        placeholder="0,00"
                        value={valor1}
                        onChange={e => { setValor1(e.target.value.replace(/[^0-9.,]/g, '')); setErrors(prev => ({ ...prev, divisao: undefined })) }}
                      />
                    </div>
                    <div style={{ fontSize: 13.5, fontWeight: 700, margin: '12px 0 6px' }}>
                      O resto, <span style={{ color: '#a78bfa' }}>R$ {fmt(base2)}</span>, em:
                    </div>
                    <div className="dco-payment-row">
                      {formasLoja.filter(f => f !== form.pagamento).map(f => (
                        <button key={f} type="button"
                          className={`dco-pay-btn${forma2 === f ? ' dco-pay-btn--active' : ''}`}
                          onClick={() => setForma2(f)}>
                          {f === 'dinheiro' ? <IconMoney /> : (f === 'pix' || f === 'pix_entrega') ? <IconPix /> : <IconCard />}
                          <span>{NOME_PAG[f] ?? f}</span>
                          {forma2 === f && <span className="dco-pay-check"><IconCheck /></span>}
                        </button>
                      ))}
                    </div>
                    {errors.divisao ? (
                      <div style={{ marginTop: 8, fontSize: 12.5, color: '#dc2626', fontWeight: 600 }}>{errors.divisao}</div>
                    ) : dividindo && base1 > 0 && base2 > 0 && (
                      <div style={{ marginTop: 10, fontSize: 13.5, lineHeight: 1.5 }}>
                        ✓ <strong>R$ {fmt(partesPag[0].valor)}</strong> no {NOME_PAG[partesPag[0].forma]}
                        {' '}+ <strong>R$ {fmt(partesPag[1].valor)}</strong> no {NOME_PAG[partesPag[1].forma]}
                      </div>
                    )}
                    {dividindo && formasEscolhidas.includes('pix') && (
                      <div style={{ marginTop: 6, fontSize: 12.5, opacity: .85, lineHeight: 1.5 }}>
                        Você paga a parte do PIX agora, pelo QR. O resto é {tipo === 'retirada' ? 'na retirada' : 'na entrega'}.
                      </div>
                    )}
                  </div>
                )}
                </>)}
                {/* Encomenda (mig 0452): entrada pelo PIX agora, resto na retirada. */}
                {encomenda && (
                  <div style={{
                    padding: '12px 14px', borderRadius: 12, lineHeight: 1.5, fontSize: 14,
                    border: '1px solid rgba(124,58,237,.45)', background: 'rgba(124,58,237,.07)',
                  }}>
                    {encSemPix ? (
                      <>Esta loja ainda não recebe a entrada pelo PIX. Fale com ela pelo WhatsApp para combinar.</>
                    ) : (
                      <>
                        <div style={{ fontWeight: 800, marginBottom: 4 }}>
                          {entradaPct < 100 ? `Entrada de ${entradaPct}% pelo PIX` : 'Pagamento pelo PIX'}
                        </div>
                        <div>
                          Você paga <strong>R$ {fmt(partesPag ? partesPag[0].valor : total)}</strong> agora, pelo PIX
                          (o QR Code aparece na próxima tela), para garantir a data.
                          {partesPag && <> O restante, <strong>R$ {fmt(partesPag[1].valor)}</strong>, você paga {tipo === 'entrega' ? 'na entrega' : 'na retirada'}.</>}
                        </div>
                        {partesPag && formasRestoEnc.length > 1 && (
                          <>
                            <div style={{ fontWeight: 700, margin: '12px 0 6px' }}>Como vai pagar o restante?</div>
                            <div className="dco-payment-row">
                              {formasRestoEnc.map(f => (
                                <button key={f} type="button"
                                  className={`dco-pay-btn${forma2 === f ? ' dco-pay-btn--active' : ''}`}
                                  onClick={() => setForma2(f)}>
                                  {f === 'dinheiro' ? <IconMoney /> : <IconCard />}
                                  <span>{NOME_PAG[f] ?? f}</span>
                                  {forma2 === f && <span className="dco-pay-check"><IconCheck /></span>}
                                </button>
                              ))}
                            </div>
                          </>
                        )}
                      </>
                    )}
                  </div>
                )}
                {acrescimoPagamento > 0 && (
                  <div style={{
                    marginTop: 10, padding: '10px 12px', borderRadius: 10,
                    background: 'rgba(234,179,8,.10)', border: '1px solid rgba(234,179,8,.35)',
                    fontSize: 13, lineHeight: 1.5,
                  }}>
                    {dividindo ? 'Na parte do cartão' : 'Nesta forma'} a loja cobra <strong>+{String(pctCartaoEscolhido).replace('.', ',')}%</strong>
                    {' '}(<strong>R$ {fmt(acrescimoPagamento)}</strong>), que é a taxa da maquineta. Já está no total.
                  </div>
                )}
                {/* PIX na entrega: nada é cobrado agora — o cliente paga na chave
                    da loja. Mostra a chave já aqui pra ele saber pra quem vai
                    pagar, e pede o comprovante no WhatsApp: é assim que a loja
                    sabe que o pagamento saiu antes de separar o pedido. */}
                {formasEscolhidas.includes('pix_entrega') && (
                  <div style={{
                    marginTop: 10, padding: '10px 12px', borderRadius: 10,
                    background: 'rgba(0,180,216,.10)', border: '1px solid rgba(0,180,216,.35)',
                    fontSize: 13, lineHeight: 1.5, color: 'var(--text,#e6e6f0)',
                  }}>
                    Mande o comprovante no <strong>WhatsApp</strong> para concluir o pedido.
                    {lojaEndereco?.chave_pix && (
                      <div style={{ marginTop: 6 }}>
                        Chave PIX: <strong style={{ wordBreak: 'break-all' }}>{lojaEndereco.chave_pix}</strong>
                        {lojaEndereco.pix_nome ? ` — ${lojaEndereco.pix_nome}` : ''}
                      </div>
                    )}
                  </div>
                )}
                {formasEscolhidas.includes('dinheiro') && (
                  <Field label={dividindo ? `Troco para R$ (dos R$ ${fmt(valorDinheiro)} no dinheiro)` : 'Troco para R$'} error={errors.troco}>
                    <input
                      className={`dco-input dco-input--troco${errors.troco ? ' dco-input--error' : ''}`}
                      placeholder={`Ex: ${fmt(Math.ceil(valorDinheiro / 10) * 10)}`}
                      value={form.troco}
                      onChange={e => set('troco', e.target.value)}
                      inputMode="decimal"
                    />
                  </Field>
                )}
              </section>

              {/* Observações */}
              <section className="dco-section" data-p="4">
                <h2 className="dco-section-title">Observações <span className="dco-optional">(opcional)</span></h2>
                <textarea
                  className="dco-textarea"
                  placeholder="Alguma observação sobre o pedido ou entrega..."
                  rows={3}
                  value={form.observacoes}
                  onChange={e => set('observacoes', e.target.value)}
                />
              </section>

              {emiteNota && (
                <section className="dco-section" data-p="4">
                  <h2 className="dco-section-title">Quer CPF ou CNPJ na nota fiscal?</h2>
                  <div style={{ display: 'flex', gap: 8 }}>
                    {[[false, 'Não'], [true, 'Sim']].map(([valor, rotulo]) => (
                      <button key={rotulo} type="button" aria-pressed={querNota === valor}
                        onClick={() => { setQuerNota(valor); setErrors(prev => ({ ...prev, documento: undefined })) }}
                        style={{
                          flex: 1, padding: '11px 0', borderRadius: 10, cursor: 'pointer', fontWeight: 700,
                          border: querNota === valor ? '2px solid #7c3aed' : '1px solid rgba(128,128,128,.4)',
                          background: querNota === valor ? 'rgba(124,58,237,.1)' : 'transparent',
                          color: 'inherit', fontSize: 14,
                        }}>{rotulo}</button>
                    ))}
                  </div>
                  {querNota && (
                    <div data-field-error={errors.documento ? true : undefined} style={{ marginTop: 10 }}>
                      <input className="dco-input" inputMode="numeric" placeholder="Digite o CPF ou CNPJ"
                        aria-label="CPF ou CNPJ na nota" value={documento} maxLength={18}
                        onChange={e => { setDocumento(e.target.value); setErrors(prev => ({ ...prev, documento: undefined })) }} />
                      {errors.documento && (
                        <p style={{ color: '#dc2626', fontSize: 12.5, margin: '6px 0 0' }}>{errors.documento}</p>
                      )}
                    </div>
                  )}
                </section>
              )}
            </div>

            <div className="dco-col-aside" data-p="5">
              <div className="dco-resumo">
                <h2 className="dco-section-title">Resumo do pedido</h2>
                <div className="dco-resumo-itens">
                  {itens.map(item => (
                    <div key={item.key ?? item.id} className="dco-resumo-item">
                      <span className="dco-resumo-item-qty">{item.quantidade}x</span>
                      <span className="dco-resumo-item-nome">
                        {item.nome}
                        {item.complementos?.length > 0 && (
                          <span style={{ display: 'block', fontSize: 12, color: 'var(--text-muted, #888)', fontWeight: 400 }}>
                            {item.complementos.map(c => `${Number(c.qtd ?? 1)}× ${c.nome}`).join(', ')}
                          </span>
                        )}
                        {item.observacao && (
                          <span style={{ display: 'block', fontSize: 12, color: 'var(--text-muted, #888)', fontWeight: 400, fontStyle: 'italic' }}>
                            📝 {item.observacao}
                          </span>
                        )}
                      </span>
                      <span className="dco-resumo-item-sub">R$ {fmt(item.quantidade * item.preco)}</span>
                    </div>
                  ))}
                </div>
                {/* Esqueceu de pôr algo (uma linguiça)? Volta pra sacola com ela já
                    aberta; o que montou fica guardado, só edita. */}
                <button type="button" className="dco-btn-voltar" style={{ width: '100%', margin: '4px 0 12px', padding: '9px 12px', fontSize: 13.5 }}
                  onClick={() => {
                    try { sessionStorage.setItem('dloja-abrir-sacola', '1') } catch { /* ignora */ }
                    navigate(-1)
                  }}>
                  ✏️ Editar itens da sacola
                </button>
                {saldoCashback > 0 && (
                  <button
                    type="button"
                    onClick={() => setUsarCashback(v => !v)}
                    style={{
                      width: '100%', textAlign: 'left', cursor: 'pointer', marginBottom: 12,
                      padding: '12px 14px', borderRadius: 10,
                      border: `1px solid ${usarCashback ? '#16a34a' : 'var(--border, #334155)'}`,
                      background: usarCashback ? 'rgba(22,163,74,.10)' : 'transparent',
                      display: 'flex', alignItems: 'center', gap: 11,
                    }}
                  >
                    <span style={{
                      width: 20, height: 20, borderRadius: 5, flexShrink: 0,
                      border: `2px solid ${usarCashback ? '#16a34a' : '#64748b'}`,
                      background: usarCashback ? '#16a34a' : 'transparent',
                      color: '#fff', fontSize: 13, lineHeight: '17px', textAlign: 'center', fontWeight: 800,
                    }}>{usarCashback ? '✓' : ''}</span>
                    <span style={{ flex: 1, minWidth: 0 }}>
                      <span style={{ display: 'block', fontWeight: 700, fontSize: 14 }}>
                        Usar meu crédito · R$ {fmt(saldoCashback)}
                      </span>
                      <span style={{ display: 'block', fontSize: 12, opacity: .75, marginTop: 1 }}>
                        {cashbackUsado < saldoCashback && usarCashback
                          ? `Dá pra usar R$ ${fmt(cashbackUsado)} neste pedido; o resto fica guardado.`
                          : 'Desconta agora do total deste pedido.'}
                      </span>
                    </span>
                  </button>
                )}

                <div className="dco-resumo-totais">
                  <div className="dco-resumo-linha">
                    <span>Subtotal</span>
                    <span>R$ {fmt(subtotal)}</span>
                  </div>
                  <div className="dco-resumo-linha">
                    <span>{tipo === 'retirada' ? 'Retirada na loja' : 'Taxa de entrega'}</span>
                    <span>
                      {freteAbatido > 0 && <s style={{ opacity: .6, marginRight: 6 }}>R$ {fmt(taxaCalculada)}</s>}
                      {tipo === 'retirada' ? 'Grátis' : taxaPendente ? 'a calcular' : taxaAplicada === 0 ? 'Grátis' : `R$ ${fmt(taxaAplicada)}`}
                    </span>
                  </div>
                  {cashbackUsado > 0 && (
                    <div className="dco-resumo-linha" style={{ color: '#16a34a' }}>
                      <span>Seu crédito</span>
                      <span>− R$ {fmt(cashbackUsado)}</span>
                    </div>
                  )}
                  {acrescimoPagamento > 0 && (
                    <div className="dco-resumo-linha">
                      <span>Taxa do cartão ({String(pctCartaoEscolhido).replace('.', ',')}%)</span>
                      <span>R$ {fmt(acrescimoPagamento)}</span>
                    </div>
                  )}
                  <div className="dco-resumo-linha dco-resumo-total">
                    <span>Total</span>
                    <strong>{taxaPendente ? `R$ ${fmt(subtotal)}+` : `R$ ${fmt(total)}`}</strong>
                  </div>
                  {dividindo && !taxaPendente && base1 > 0 && base2 > 0 && partesPag.map(p => (
                    <div key={p.forma} className="dco-resumo-linha" style={{ fontSize: 13, opacity: .85 }}>
                      <span>• {NOME_PAG[p.forma] ?? p.forma}</span>
                      <span>R$ {fmt(p.valor)}</span>
                    </div>
                  ))}
                </div>

                {tipo === 'entrega' && promoFrete.ligada && !promoFrete.longe && !bairroBloqueado && !foraDoRaio && (promoFrete.falta > 0 || freteAbatido > 0) && (
                  <div className="dco-erro-global" style={{ background: 'rgba(22,163,74,.12)', border: '1px solid #16a34a', color: '#16a34a' }}>
                    {freteAbatido > 0
                      ? <>🎉 Você ganhou <strong>{taxaAplicada === 0 ? 'frete grátis' : `R$ ${fmt(freteAbatido)} de desconto no frete`}</strong>!</>
                      : <>🛵 Faltam <strong>R$ {fmt(promoFrete.falta)}</strong> em produtos pra ganhar <strong>{promoFrete.gratis ? 'frete grátis' : `R$ ${fmt(promoFrete.valor)} de desconto no frete`}</strong>{promoFrete.km > 0 && <> (até {String(promoFrete.km).replace('.', ',')} km)</>}.</>}
                  </div>
                )}

                {faltaMinimo && (
                  <div className="dco-erro-global" style={{ background: 'rgba(217,119,6,.12)', border: '1px solid #d97706', color: '#d97706' }}>
                    Pedido mínimo p/ entrega: <strong>R$ {fmt(pedidoMinimo)}</strong> · faltam <strong>R$ {fmt(faltamParaMinimo)}</strong> em produtos.
                  </div>
                )}

                {bairroBloqueado && (
                  <div className="dco-erro-global" style={{ background: 'rgba(220,38,38,.12)', border: '1px solid #dc2626', color: '#dc2626' }}>
                    😔 Ainda não entregamos no bairro <strong>{form.bairro}</strong>. Se quiser, escolha <strong>Retirada</strong>.
                  </div>
                )}

                {foraDoRaio && (
                  <div className="dco-erro-global" style={{ background: 'rgba(220,38,38,.12)', border: '1px solid #dc2626', color: '#dc2626' }}>
                    😔 Seu endereço fica a <strong>{distCliente.toFixed(1)} km</strong> e a loja entrega até <strong>{String(raioLoja).replace('.', ',')} km</strong>.
                    {permiteRetirada && <> Se quiser, escolha <strong>Retirada</strong>.</>}
                  </div>
                )}

                {taxaIndefinida && (
                  <div className="dco-erro-global" style={{ background: 'rgba(234,179,8,.12)', border: '1px solid #eab308', color: '#eab308' }}>
                    {calculandoEntrega
                      ? (configNaoCarregou ? '⏳ Carregando a taxa de entrega... se demorar, recarregue a página.' : '⏳ Calculando a entrega pelo caminho da moto...')
                      : <>📍 Falta marcar seu endereço no mapa pra calcular a taxa de entrega. Toque em <strong>“Marcar no mapa”</strong> acima.</>}
                  </div>
                )}

                {erroGlobal && <div className="dco-erro-global">{erroGlobal}</div>}

                {/* "Fazer pedido" dava a entender que o pedido já estava feito:
                    a pessoa montava a sacola, chegava aqui e ia embora achando
                    que a loja tinha recebido. O funil flagrou duas num dia só na
                    CD Bom — uma com R$ 246,20 na sacola. O texto agora diz que
                    falta um passo e pra onde ele vai. */}
                <button type="submit" className="dco-btn-submit" disabled={enviando || faltaMinimo || bairroBloqueado || foraDoRaio || taxaIndefinida}>
                  {enviando ? <><span className="dco-spinner" />Enviando pedido...</>
                    : bairroBloqueado ? 'Não entregamos no seu bairro'
                    : foraDoRaio ? 'Fora da área de entrega'
                    : calculandoEntrega ? 'Calculando a entrega...'
                    : taxaPendente ? 'Marque seu endereço no mapa'
                    : faltaMinimo ? `Faltam R$ ${fmt(faltamParaMinimo)} p/ o mínimo` : 'Fechar e enviar para a loja'}
                </button>
              </div>
            </div>
          </div>

          {erroGlobal && <div className="dco-erro-global dco-erro-mobile">{erroGlobal}</div>}

          {/* Botão do celular — é por onde quase todo pedido sai. Tem que travar
              pelos MESMOS motivos do botão do desktop; antes ele nem olhava o
              bairro bloqueado. */}
          <div className="dco-submit-mobile">
            {passo < 5 ? (
              <div className="dco-passos-nav">
                {passo > 0 && (
                  <button type="button" className="dco-btn-voltar" onClick={voltarPasso}>Voltar</button>
                )}
                <button type="button" className="dco-btn-submit" onClick={proximoPasso}>
                  Próximo · {SEQ_PASSOS.indexOf(passo) + 1}/{SEQ_PASSOS.length}
                </button>
              </div>
            ) : (
              <>
                {taxaIndefinida && (
                  <div style={{ fontSize: 12.5, fontWeight: 700, color: '#eab308', textAlign: 'center', marginBottom: 8 }}>
                    {calculandoEntrega
                      ? '⏳ Carregando a taxa de entrega...'
                      : '📍 Marque seu endereço no mapa pra calcular a entrega'}
                  </div>
                )}
                <div className="dco-passos-nav">
                  <button type="button" className="dco-btn-voltar" onClick={voltarPasso}>Voltar</button>
                  <button type="submit" className="dco-btn-submit"
                    disabled={enviando || faltaMinimo || bairroBloqueado || foraDoRaio || taxaIndefinida}>
                    {enviando
                      ? <><span className="dco-spinner" />Enviando pedido...</>
                      : bairroBloqueado
                      ? 'Não entregamos no seu bairro'
                      : foraDoRaio
                      ? 'Fora da área de entrega'
                      : calculandoEntrega
                      ? 'Calculando a entrega...'
                      : taxaPendente
                      ? 'Marque seu endereço no mapa'
                      : faltaMinimo
                      ? `Faltam R$ ${fmt(faltamParaMinimo)} p/ o mínimo`
                      : `Fechar e enviar · R$ ${fmt(total)}`}
                  </button>
                </div>
              </>
            )}
          </div>
        </form>
      </main>

      {mapaAberto && (
        <MapaLocalizador
          empresaIdMapa={state?.empresaId}
          pelaRua={!!lojaEndereco?.taxa_pela_rua}
                        fatorRua={lojaEndereco?.fator_rua}
          storeLat={lojaEndereco?.latitude}
          storeLng={lojaEndereco?.longitude}
          raioKm={lojaEndereco?.raio_entrega_km}
          taxas={lojaEndereco?.taxas_entrega_km}
          taxaBairro={bairroTaxaFixa ? (Number(cfgBairro.taxa) || 0) : null}
          bairroBloqueado={bairroBloqueado}
          forcado={mapaForcado}
          initial={coordCliente}
          endereco={{ rua: form.rua, numero: form.numero, bairro: form.bairro, cidade: form.cidade, estado: form.estado, cep: form.cep }}
          exigeManual={reconfirmar}
          onConfirm={confirmarMapa}
          onClose={() => { setMapaForcado(false); setMapaAberto(false) }}
        />
      )}
    </div>
  )
}

function Field({ label, required, error, hint, children }) {
  return (
    <label className="dco-field">
      <span className="dco-label">
        {label}
        {required && <span className="dco-required">*</span>}
        {hint && <span style={{ fontWeight: 400, fontSize: 12, color: 'var(--text-muted, #888)', marginLeft: 4 }}>({hint})</span>}
      </span>
      {children}
      {error && <span className="dco-field-error" data-field-error>{error}</span>}
    </label>
  )
}
