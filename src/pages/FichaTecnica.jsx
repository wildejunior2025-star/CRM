import { useCallback, useEffect, useMemo, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { supabase, fetchAll } from '../lib/supabaseClient'
import BuscaSelect from '../components/BuscaSelect'
import { useAuth } from '../hooks/useAuth'
import '../components/Page.css'
import { recadoDeErro } from '../lib/erroRede'
import { CATEGORIAS_INSUMO, ICONE_CATEGORIA } from '../lib/categoriasFinanceiro'
import { useCategoriasInsumo, FIGURINHAS_CATEGORIA } from '../hooks/useCategoriasInsumo'

// Normaliza pra busca: tira acento e deixa minúsculo. Assim "feijao" acha "Feijão".
const normTxt = (s) => (s ?? '').normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase().trim()

// ── Unidades e conversão ──────────────────────────────────────────────
// Tudo é convertido pra uma "unidade base" (grama / ml / unidade) pra poder
// somar e dividir sem erro. Peso e volume usam o mesmo fator (x1000), então
// kg↔g e L↔ml funcionam igual. O importante é a loja não misturar peso com
// volume na MESMA matéria-prima (ex.: cadastrar farinha em kg e usar em ml).
const UNIDADES = ['kg', 'g', 'L', 'ml', 'un']
const FATOR = { kg: 1000, g: 1, L: 1000, ml: 1, un: 1 }
const emBase = (qtd, unidade) => Number(qtd || 0) * (FATOR[unidade] || 1)
// Custo por 1 unidade base (grama/ml/un) de uma matéria-prima.
const custoBase = (mp) => Number(mp?.custo || 0) / (FATOR[mp?.unidade] || 1)

const brl = (v) => Number(v || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })

// ── Trio da compra: quantidade × preço por unidade = total pago ──
// Os campos guardam TEXTO, não número. Guardar número quebrava a digitação de
// "5,66": ao teclar a vírgula o valor virava 5 e a vírgula sumia.
const numOuNulo = (s) => {
  const v = Number(String(s ?? '').replace(',', '.'))
  return Number.isFinite(v) && v > 0 ? v : null
}
const txtNum = (v, casas) => String(Math.round(v * 10 ** casas) / 10 ** casas).replace('.', ',')
// Sabendo dois dos três, o terceiro sai sozinho. Recalcula sempre o campo que
// foi mexido HÁ MAIS TEMPO — assim o número que a pessoa acabou de digitar
// nunca é reescrito na cara dela. Digitou "paguei 17" com o preço do quilo
// cadastrado? Ele responde quantos quilos vieram.
const ORDEM_PADRAO = ['unit', 'qtd', 'total']
function recalcTrio(linha, campoEditado) {
  const ordem = [campoEditado, ...(linha.ordem || ORDEM_PADRAO).filter(c => c !== campoEditado)]
  const alvo = ordem[2]
  const q = numOuNulo(linha.qtdTxt)
  const u = numOuNulo(linha.unitTxt)
  const t = numOuNulo(linha.totalTxt)
  const out = { ...linha, ordem }
  if (alvo === 'total' && q && u) out.totalTxt = txtNum(q * u, 2)
  if (alvo === 'unit' && q && t) out.unitTxt = txtNum(t / q, 2)
  if (alvo === 'qtd' && u && t) out.qtdTxt = txtNum(t / u, 3)
  return out
}
// Valores muito pequenos (custo por grama) — mostra mais casas pra não virar R$0,00.
const brl4 = (v) => 'R$ ' + Number(v || 0).toLocaleString('pt-BR', { minimumFractionDigits: 4, maximumFractionDigits: 4 })
// Mostra a quantidade de um jeito amigável: 2000 g vira "2 kg", 1500 ml vira "1,5 L".
const fmtQtd = (qtd, unid) => {
  const n = Number(qtd || 0)
  if (unid === 'g' && n >= 1000) return (n / 1000).toLocaleString('pt-BR', { maximumFractionDigits: 3 }) + ' kg'
  if (unid === 'ml' && n >= 1000) return (n / 1000).toLocaleString('pt-BR', { maximumFractionDigits: 3 }) + ' L'
  return n.toLocaleString('pt-BR', { maximumFractionDigits: 3 }) + ' ' + unid
}

// Custo de uma linha de ingrediente (quantidade usada × custo por unidade base).
// A linha pode ser um insumo comprado (custo_unit gravado) ou uma SUB-RECEITA —
// nesse caso o custo vem da ficha de baixo, calculada na hora, pra receita de
// cima acompanhar quando o preço da farinha muda lá embaixo.
const custoItem = (it, custoDeFicha) => {
  const unit = (it.ficha_ref_id && custoDeFicha) ? custoDeFicha(it.ficha_ref_id) : Number(it.custo_unit || 0)
  return emBase(it.quantidade, it.unidade) * unit
}

// Calcula tudo de uma ficha: custo total, custo por porção e margem.
// precoVenda vem do que estiver vinculado (produto do catálogo OU complemento).
function calcularFicha(ficha, itens, precoVenda = 0, custoDeFicha = null) {
  const custoTotal = (itens || []).reduce((s, it) => s + custoItem(it, custoDeFicha), 0)
  const rendBase = emBase(ficha.rendimento, ficha.unid_rendimento)
  const custoPorBase = rendBase > 0 ? custoTotal / rendBase : 0
  const porcaoBase = emBase(ficha.peso_porcao, ficha.unid_porcao)
  const custoPorcao = custoPorBase * porcaoBase
  const preco = Number(precoVenda || 0)
  const temVenda = preco > 0
  const lucro = temVenda ? preco - custoPorcao : 0
  const margemPct = temVenda ? (lucro / preco) * 100 : 0
  return { custoTotal, custoPorBase, custoPorcao, precoVenda: preco, temVenda, lucro, margemPct }
}

// Descobre o vínculo de uma ficha (produto ou complemento) já com nome e preço.
function vinculoDe(f) {
  if (f.produtos) return { tipo: 'produto', nome: f.produtos.nome, preco: Number(f.produtos.preco_venda || 0) }
  if (f.complemento_opcoes) return { tipo: 'complemento', nome: f.complemento_opcoes.nome, preco: Number(f.complemento_opcoes.preco_adicional || 0) }
  return null
}

// Uma ficha usa outra? (em qualquer nível). Serve pra não deixar a Massa entrar
// na Coxinha e a Coxinha entrar na Massa — o custo ficaria rodando em círculo.
function fichaUsa(id, alvo, itensPorFicha, vistos = new Set()) {
  if (id === alvo) return true
  if (vistos.has(id)) return false
  vistos.add(id)
  return (itensPorFicha[id] || []).some(it => it.ficha_ref_id && fichaUsa(it.ficha_ref_id, alvo, itensPorFicha, vistos))
}

const emptyMateria = { nome: '', unidade: 'kg', custo: '', ativo: true, quantidade: '', pago: '', estoque_minimo: '', categoria: '' }
const SEM_CATEGORIA = 'Sem categoria'
const linhaVazia = () => ({ materia_prima_id: '', ficha_ref_id: '', nome: '', quantidade: '', unidade: 'g', custo_unit: 0 })
const emptyFicha = {
  nome: '', produto_id: '', complemento_opcao_id: '', rendimento: '', unid_rendimento: 'g',
  peso_porcao: '', unid_porcao: 'g', observacoes: '', baixa_estoque: false, itens: [linhaVazia()],
}

const stepBtn = { width: 28, height: 28, borderRadius: 6, cursor: 'pointer', border: '1px solid var(--border)', background: 'transparent', color: 'var(--text)', fontSize: 16, lineHeight: 1, flexShrink: 0 }

// modo 'fichas' (rota /ficha-tecnica): só as receitas. modo 'insumos' (dentro de Estoque → Tem agora):
// o cadastro e o saldo das matérias-primas. Compras e histórico saíram daqui em 27/10/2026 — moram em
// Estoque → Entrou e saiu (eram a terceira tela mostrando a mesma coisa).
export default function FichaTecnica({ modo = 'fichas' }) {
  const { profile } = useAuth()
  const empresaId = profile?.empresa_id ?? null
  const navigate = useNavigate()
  const [searchParams, setSearchParams] = useSearchParams()
  const aba = modo === 'insumos' ? 'materias' : 'fichas'
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)

  const [materias, setMaterias] = useState([])
  const [fichas, setFichas] = useState([])
  const [itensPorFicha, setItensPorFicha] = useState({}) // ficha_id -> [itens]
  const [produtos, setProdutos] = useState([])
  const [complementos, setComplementos] = useState([]) // opções de complemento (com grupo)

  // modais
  const [showMateria, setShowMateria] = useState(false)
  const [materiaForm, setMateriaForm] = useState(emptyMateria)
  const [materiaEdit, setMateriaEdit] = useState(null)
  const [salvandoMateria, setSalvandoMateria] = useState(false)
  const [buscaMateria, setBuscaMateria] = useState('')

  // Estoque das matérias-primas
  const [saldoMat, setSaldoMat] = useState({})   // materia_prima_id -> quantidade_atual
  const [saldoProd, setSaldoProd] = useState({}) // produto_id -> quantidade_atual
  const [showMov, setShowMov] = useState(false)
  const [movMateria, setMovMateria] = useState(null)
  const [movTipo, setMovTipo] = useState('entrada') // 'entrada' | 'saida' | 'ajuste'
  // Quantidade, preço por unidade e total pago da compra. Preencheu dois, o
  // terceiro sai sozinho. O valor fica na linha do movimento, que ninguém
  // reescreve depois — é isso que dá o histórico "no dia 17/08 gastei tanto".
  const [movTrio, setMovTrio] = useState({ qtdTxt: '', unitTxt: '', totalTxt: '', ordem: ORDEM_PADRAO })
  const [movAtualizaCusto, setMovAtualizaCusto] = useState(true)
  const [savingMov, setSavingMov] = useState(false)
  const saldoDe = (id) => Number(saldoMat[id] ?? 0)

  // Carrinho rápido (mesma tela pra dar BAIXA ou ENTRADA em vários insumos de uma vez).
  const [showBaixa, setShowBaixa] = useState(false)
  const [movMotivo, setMovMotivo] = useState('')      // justificativa da saída (obrigatória)
  const [cartMotivo, setCartMotivo] = useState('')
  const [cartTipo, setCartTipo] = useState('saida') // 'saida' (baixa) | 'entrada'
  const [baixaBusca, setBaixaBusca] = useState('')
  const [baixaCart, setBaixaCart] = useState([]) // [{ id, nome, unidade, qtd, pago }]
  const [cartAtualizaCusto, setCartAtualizaCusto] = useState(true)
  const [salvandoBaixa, setSalvandoBaixa] = useState(false)

  const [showFicha, setShowFicha] = useState(false)
  const [fichaForm, setFichaForm] = useState(emptyFicha)
  const [fichaEdit, setFichaEdit] = useState(null)
  const [salvando, setSalvando] = useState(false)

  // "Ingrediente em várias fichas": põe o mesmo ingrediente (ex.: 90 g de camarão)
  // em vários pratos de uma vez, e cria a ficha dos produtos que ainda não têm.
  const [showLote, setShowLote] = useState(false)
  const [loteIng, setLoteIng] = useState('')
  const [loteQtd, setLoteQtd] = useState('')
  const [loteUnid, setLoteUnid] = useState('g')
  const [loteBusca, setLoteBusca] = useState('')
  const [loteSel, setLoteSel] = useState({})   // 'fi:<id>' ou 'pr:<id>' -> true
  const [salvandoLote, setSalvandoLote] = useState(false)

  const carregar = useCallback(async () => {
    if (!empresaId) return
    setLoading(true)
    setError(null)
    try {
      const [mp, fi, it, pr, cp, sm, sp] = await Promise.all([
        supabase.from('materias_primas').select('*').eq('empresa_id', empresaId).order('nome'),
        supabase.from('fichas_tecnicas').select('*, produtos(id, nome, preco_venda), complemento_opcoes(id, nome, preco_adicional)').eq('empresa_id', empresaId).order('nome'),
        supabase.from('ficha_itens').select('*').eq('empresa_id', empresaId),
        fetchAll(() => supabase.from('produtos').select('id, nome, preco_venda, preco_custo, controla_estoque').eq('empresa_id', empresaId).eq('ativo', true).order('nome').order('id')),
        supabase.from('complemento_opcoes').select('id, nome, preco_adicional, complemento_grupos!inner(nome, empresa_id)').eq('complemento_grupos.empresa_id', empresaId).order('nome'),
        supabase.from('materia_prima_saldo').select('materia_prima_id, quantidade_atual'),
        // Saldo dos produtos de revenda: o carrinho de entrada aceita os dois.
        supabase.from('estoque_saldo').select('produto_id, quantidade_atual'),
      ])
      if (mp.error) throw mp.error
      if (fi.error) throw fi.error
      if (it.error) throw it.error
      if (pr.error) throw pr.error
      if (cp.error) throw cp.error
      setMaterias(mp.data || [])
      setFichas(fi.data || [])
      setProdutos(pr.data || [])
      setComplementos((cp.data || []).map(c => ({ id: c.id, nome: c.nome, preco: Number(c.preco_adicional || 0), grupo: c.complemento_grupos?.nome || '' })))
      setSaldoMat(Object.fromEntries((sm.data || []).map(r => [r.materia_prima_id, Number(r.quantidade_atual || 0)])))
      setSaldoProd(Object.fromEntries((sp.data || []).map(r => [r.produto_id, Number(r.quantidade_atual || 0)])))
      const grupos = {}
      for (const linha of (it.data || [])) {
        (grupos[linha.ficha_id] = grupos[linha.ficha_id] || []).push(linha)
      }
      setItensPorFicha(grupos)
    } catch (e) {
      setError(e.message || 'Erro ao carregar')
    } finally {
      setLoading(false)
    }
  }, [empresaId])

  useEffect(() => { carregar() }, [carregar])


  // ── Matérias-primas ──────────────────────────────────────────────
  // Avisa (em vermelho) se já existe uma matéria-prima com esse nome — ignorando
  // acento e maiúscula, então "Creme de Leite" acha "creme de leite".
  const materiaRepetida = useMemo(() => {
    const q = normTxt(materiaForm.nome)
    if (!q) return null
    return materias.find(m => normTxt(m.nome) === q && m.id !== materiaEdit?.id) || null
  }, [materiaForm.nome, materias, materiaEdit])

  // Preço por unidade da compra que está sendo cadastrada (pagou ÷ quantidade).
  const materiaUnit = useMemo(() => {
    const qtd = Number(String(materiaForm.quantidade ?? '').replace(',', '.'))
    const pago = Number(String(materiaForm.pago ?? '').replace(',', '.'))
    if (!(qtd > 0) || !(pago > 0)) return null
    return pago / qtd
  }, [materiaForm.quantidade, materiaForm.pago])

  // Busca da lista: sem acento e sem maiúscula, então "feijao" acha "Feijão".
  const materiasFiltradas = useMemo(() => {
    const q = normTxt(buscaMateria)
    return q ? materias.filter(m => normTxt(m.nome).includes(q)) : materias
  }, [materias, buscaMateria])

  function abrirNovaMateria(nome) {
    // Chamada direta no onClick manda o evento do clique — só aceita texto mesmo.
    const inicial = typeof nome === 'string' ? nome.trim() : ''
    setMateriaEdit(null)
    setMateriaForm(inicial ? { ...emptyMateria, nome: inicial } : emptyMateria)
    setShowMateria(true)
  }
  const { proprias: catProprias, icone: iconeCat, criar: criarCatLoja } = useCategoriasInsumo(empresaId)
  const [novaCat, setNovaCat] = useState(null)   // { nome, icone } enquanto cria uma categoria própria
  async function criarCategoria() {
    let nome = (novaCat?.nome || '').trim().replace(/\s+/g, ' ')
    if (!nome) { alert('Digite o nome da categoria.'); return }
    nome = nome.charAt(0).toUpperCase() + nome.slice(1)
    const padrao = CATEGORIAS_INSUMO.find(c => normTxt(c) === normTxt(nome))
    if (padrao) { setMateriaForm(f => ({ ...f, categoria: padrao })); setNovaCat(null); return }
    const erro = await criarCatLoja(nome, novaCat.icone)
    if (erro) { alert(recadoDeErro(erro, 'criar a categoria')); return }
    setMateriaForm(f => ({ ...f, categoria: nome }))
    setNovaCat(null)
  }

  // "+ Cadastrar matéria-prima" da Ficha Técnica chega aqui com ?nova=1: já abre o formulário.
  useEffect(() => {
    if (modo !== 'insumos' || searchParams.get('nova') !== '1') return
    abrirNovaMateria()
    setSearchParams((p) => { const n = new URLSearchParams(p); n.delete('nova'); return n }, { replace: true })
  }, [modo, searchParams, setSearchParams])

  function abrirEditarMateria(m) {
    setMateriaEdit(m)
    setMateriaForm({ nome: m.nome, unidade: m.unidade, custo: String(m.custo ?? ''), ativo: m.ativo, estoque_minimo: Number(m.estoque_minimo) > 0 ? String(m.estoque_minimo) : '', categoria: m.categoria || '' })
    setShowMateria(true)
  }
  async function salvarMateria(e) {
    e.preventDefault()
    if (salvandoMateria) return   // trava o clique repetido no Salvar (era o que criava cópias)
    if (!materiaForm.nome.trim()) return
    if (materiaRepetida && !confirm(`Já existe "${materiaRepetida.nome}" na sua lista.\n\nCadastrar mesmo assim (vai ficar repetido)?`)) return
    // Se ele disse quanto pagou pela quantidade que está entrando, esse é o custo
    // por unidade — não precisa digitar o preço duas vezes.
    const custoDigitado = Number(String(materiaForm.custo).replace(',', '.')) || 0
    const payload = {
      empresa_id: empresaId,
      nome: materiaForm.nome.trim(),
      unidade: materiaForm.unidade,
      custo: custoDigitado > 0 ? custoDigitado : (materiaUnit ?? 0),
      ativo: !!materiaForm.ativo,
      estoque_minimo: Number(String(materiaForm.estoque_minimo ?? '').replace(',', '.')) || 0,
      // Vazio no cadastro novo = o banco dá o palpite pelo nome (mig 0408).
      categoria: materiaForm.categoria || null,
    }
    setSalvandoMateria(true)
    try {
      if (materiaEdit) {
        const { error } = await supabase.from('materias_primas').update(payload).eq('id', materiaEdit.id)
        if (error) { alert(recadoDeErro(error, 'salvar')); return }
      } else {
        const { data, error } = await supabase.from('materias_primas').insert(payload).select('id').single()
        if (error) { alert(recadoDeErro(error, 'salvar')); return }
        // Cadastrou já com a quantidade → a compra de hoje entra junto, no mesmo
        // clique. É o que evita cadastrar agora e ter que dar entrada depois.
        const qtdIni = Number(String(materiaForm.quantidade ?? '').replace(',', '.'))
        if (data?.id && Number.isFinite(qtdIni) && qtdIni > 0) {
          const unit = materiaUnit ?? (payload.custo > 0 ? payload.custo : null)
          await supabase.from('materia_prima_movimentos').insert({
            empresa_id: empresaId, materia_prima_id: data.id, tipo: 'entrada', quantidade: qtdIni,
            custo_unit: unit, valor_total: unit ? unit * qtdIni : null,
            observacao: 'Compra lançada no cadastro do insumo',
          })
        }
      }
      setShowMateria(false)
      carregar()
    } finally {
      setSalvandoMateria(false)
    }
  }
  async function excluirMateria(m) {
    if (!confirm(`Excluir a matéria-prima "${m.nome}"?`)) return
    const { error } = await supabase.from('materias_primas').delete().eq('id', m.id)
    if (error) { alert(recadoDeErro(error, 'excluir')); return }
    carregar()
  }

  // ── Estoque da matéria-prima (comprei / usei / acertar) ──
  function abrirMov(m) {
    setMovMateria(m)
    setMovTipo('entrada')
    setMovMotivo('')
    const custo = Number(m.custo || 0)
    setMovTrio({ qtdTxt: '', unitTxt: custo > 0 ? txtNum(custo, 2) : '', totalTxt: '', ordem: ORDEM_PADRAO })
    setMovAtualizaCusto(true)
    setShowMov(true)
  }
  function setMovCampo(campo, val) {
    const chave = campo === 'qtd' ? 'qtdTxt' : campo === 'unit' ? 'unitTxt' : 'totalTxt'
    setMovTrio(t => recalcTrio({ ...t, [chave]: val }, campo))
  }
  const movUnit = numOuNulo(movTrio.unitTxt)
  async function salvarMov(e) {
    e.preventDefault()
    const m = movMateria
    const qtd = Number(String(movTrio.qtdTxt).replace(',', '.'))
    if (!Number.isFinite(qtd) || qtd < 0) { alert('Digite uma quantidade válida.'); return }
    let quantidade = qtd
    if (movTipo === 'ajuste') {
      // "Acertar": o valor digitado é o total contado; gravamos só a diferença.
      quantidade = qtd - saldoDe(m.id)
    } else if (qtd <= 0) {
      alert('Digite uma quantidade maior que zero.'); return
    }
    const pagoBruto = numOuNulo(movTrio.totalTxt) ?? (movUnit && qtd > 0 ? movUnit * qtd : null)
    const pago = pagoBruto ?? 0
    const temPago = movTipo === 'entrada' && pago > 0
    // SAÍDA só com justificativa — e pela função do banco que carimba quem fez e
    // quando, lança o prejuízo nos custos imprevistos e tira do estoque (mig 0331).
    // O vendedor não escreve saída direto no estoque: só por aqui.
    if (movTipo === 'saida') {
      if (!movMotivo.trim()) { alert('Diga o que aconteceu (ex.: caiu no chão, joguei fora).'); return }
      setSavingMov(true)
      const { error: erroSaida } = await supabase.rpc('imprevisto_registrar_mp', {
        p_materia_prima_id: m.id, p_quantidade: quantidade, p_descricao: movMotivo.trim(),
      })
      setSavingMov(false)
      if (erroSaida) { alert(erroSaida.message || recadoDeErro(erroSaida, 'movimentar')); return }
      setShowMov(false); carregar()
      return
    }
    setSavingMov(true)
    const { error } = await supabase.from('materia_prima_movimentos').insert({
      empresa_id: empresaId, materia_prima_id: m.id, tipo: movTipo, quantidade,
      custo_unit: temPago ? movUnit : null,
      valor_total: temPago ? pago : null,
      observacao: movTipo === 'ajuste' ? `Acerto de contagem por ${profile?.nome || 'usuário'}` : null,
      created_by: profile?.id ?? null,
    })
    // O custo do cadastro é o que a ficha técnica usa pra calcular o prato. Se o
    // preço mudou na compra, ele tem que acompanhar — mas só se o dono deixar.
    if (!error && temPago && movAtualizaCusto && movUnit > 0) {
      await supabase.from('materias_primas').update({ custo: movUnit }).eq('id', m.id)
    }
    setSavingMov(false)
    if (error) { alert(recadoDeErro(error, 'movimentar')); return }
    setShowMov(false); carregar()
  }
  // Total de dinheiro parado em matéria-prima (saldo × custo).
  const totalMaterias = useMemo(
    () => materias.reduce((s, m) => s + Number(saldoMat[m.id] ?? 0) * Number(m.custo || 0), 0),
    [materias, saldoMat],
  )
  // Estoque por categoria: subtotal de cada uma (sobre TODAS as matérias, não só as filtradas pela busca,
  // pro número não mudar quando ele procura algo) e os itens que a busca deixou passar.
  const [catAberta, setCatAberta] = useState(() => new Set())
  const gruposMaterias = useMemo(() => {
    const por = new Map()
    for (const m of materias) {
      const cat = m.categoria || SEM_CATEGORIA
      if (!por.has(cat)) por.set(cat, { cat, itens: [], total: 0, baixos: 0 })
      const g = por.get(cat)
      const saldo = Number(saldoMat[m.id] ?? 0)
      g.total += saldo * Number(m.custo || 0)
      if (Number(m.estoque_minimo) > 0 && saldo <= Number(m.estoque_minimo)) g.baixos++
    }
    for (const m of materiasFiltradas) por.get(m.categoria || SEM_CATEGORIA).itens.push(m)
    const ordem = [...CATEGORIAS_INSUMO, SEM_CATEGORIA]
    return [...por.values()].sort((a, b) => {
      const ia = ordem.indexOf(a.cat), ib = ordem.indexOf(b.cat)
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib)
    })
  }, [materias, materiasFiltradas, saldoMat])

  // ── Carrinho rápido (baixa ou entrada de insumos) ──
  function abrirCarrinho(tipo) { setCartTipo(tipo); setCartMotivo(''); setBaixaBusca(''); setBaixaCart([]); setCartAtualizaCusto(true); setShowBaixa(true) }
  // A lista do carrinho de ENTRADA mistura insumo e produto de revenda: quem
  // chega da compra tem tudo no mesmo saco. Cada opção carrega de onde veio, e na
  // hora de salvar cada uma vai pro estoque certo. Na BAIXA só entra insumo — dar
  // baixa de produto é venda/quebra, isso é da tela de Estoque.
  const opcoesCarrinho = useMemo(() => {
    const ins = materias.filter(m => m.ativo).map(m => ({
      key: 'mat:' + m.id, id: m.id, origem: 'mat', nome: m.nome,
      unidade: m.unidade, custo: Number(m.custo || 0), saldo: Number(saldoMat[m.id] ?? 0),
    }))
    if (cartTipo !== 'entrada') return ins
    const prods = produtos.filter(p => p.controla_estoque !== false).map(p => ({
      key: 'prod:' + p.id, id: p.id, origem: 'prod', nome: p.nome,
      unidade: 'un', custo: Number(p.preco_custo || 0), saldo: Number(saldoProd[p.id] ?? 0),
    }))
    return [...ins, ...prods].sort((a, b) => a.nome.localeCompare(b.nome, 'pt-BR'))
  }, [materias, produtos, saldoMat, saldoProd, cartTipo])

  function addBaixa(m) {
    setBaixaCart(prev => {
      const i = prev.findIndex(x => x.key === m.key)
      if (i >= 0) {
        const c = prev.slice()
        c[i] = recalcTrio({ ...c[i], qtdTxt: txtNum((numOuNulo(c[i].qtdTxt) ?? 0) + 1, 3) }, 'qtd')
        return c
      }
      // Preço do cadastro já entra preenchido: com ele, digitar só o total pago
      // resolve a quantidade sozinha. O total nasce VAZIO de propósito — se
      // viesse preenchido, ele contaria como "campo recente" e o primeiro valor
      // digitado recalcularia a coisa errada.
      const unitTxt = m.custo > 0 ? txtNum(m.custo, 2) : ''
      return [...prev, {
        key: m.key, id: m.id, origem: m.origem, nome: m.nome, unidade: m.unidade,
        qtdTxt: '1', unitTxt, totalTxt: '', ordem: ORDEM_PADRAO,
      }]
    })
  }
  // Um único caminho pros três campos: escreve o texto e deixa o trio se ajustar.
  function setBaixaCampo(key, campo, val) {
    const chave = campo === 'qtd' ? 'qtdTxt' : campo === 'unit' ? 'unitTxt' : 'totalTxt'
    setBaixaCart(prev => prev.map(x => x.key === key ? recalcTrio({ ...x, [chave]: val }, campo) : x))
  }
  function mudarBaixaQtd(key, delta) {
    setBaixaCart(prev => prev.flatMap(x => {
      if (x.key !== key) return [x]
      const q = Math.round(((numOuNulo(x.qtdTxt) ?? 0) + delta) * 1000) / 1000
      return q <= 0 ? [] : [recalcTrio({ ...x, qtdTxt: txtNum(q, 3) }, 'qtd')]
    }))
  }
  function removerBaixa(key) { setBaixaCart(prev => prev.filter(x => x.key !== key)) }

  // Cadastrar um INSUMO novo sem sair do carrinho. Chegou da feira com uma coisa
  // que não estava na lista? Cadastra e já cai no carrinho, no mesmo lugar.
  // Produto de revenda não dá: precisa de preço de venda e categoria (Catálogo).
  const [novoUnid, setNovoUnid] = useState('kg')
  const [criandoNoCarrinho, setCriandoNoCarrinho] = useState(false)
  async function cadastrarNoCarrinho() {
    const nome = baixaBusca.trim()
    if (!nome) return
    const ja = opcoesCarrinho.find(o => normTxt(o.nome) === normTxt(nome))
    if (ja) { addBaixa(ja); setBaixaBusca(''); return }   // já existia: só joga no carrinho
    setCriandoNoCarrinho(true)
    const { data, error } = await supabase.from('materias_primas')
      .insert({ empresa_id: empresaId, nome, unidade: novoUnid, custo: 0, ativo: true })
      .select('*').single()
    setCriandoNoCarrinho(false)
    if (error) { alert('Não deu pra cadastrar: ' + error.message); return }
    setMaterias(prev => [...prev, data].sort((a, b) => a.nome.localeCompare(b.nome, 'pt-BR')))
    addBaixa({ key: 'mat:' + data.id, id: data.id, origem: 'mat', nome: data.nome, unidade: data.unidade, custo: 0 })
    setBaixaBusca('')
  }
  const baixaFiltradas = useMemo(() => {
    const q = normTxt(baixaBusca)
    return q ? opcoesCarrinho.filter(o => normTxt(o.nome).includes(q)) : opcoesCarrinho
  }, [opcoesCarrinho, baixaBusca])
  // Números de verdade a partir do texto de cada linha (o preço só vale na entrada).
  const cartComPreco = useMemo(() => baixaCart.map(x => {
    const qtd = numOuNulo(x.qtdTxt)
    const unit = cartTipo === 'entrada' ? numOuNulo(x.unitTxt) : null
    const total = cartTipo === 'entrada' ? numOuNulo(x.totalTxt) : null
    return { ...x, qtd: qtd ?? 0, unit, pagoNum: total ?? (qtd && unit ? qtd * unit : null) }
  }), [baixaCart, cartTipo])
  const cartTotal = useMemo(
    () => cartComPreco.reduce((s, x) => s + (x.pagoNum ?? 0), 0),
    [cartComPreco],
  )


  async function confirmarBaixa() {
    const itens = cartComPreco.filter(x => x.qtd > 0)
    if (!itens.length) return
    // Mesmo carrinho, dois destinos: insumo vai pro estoque de matéria-prima,
    // produto de revenda vai pro estoque do catálogo (que é o que baixa na venda).
    // Baixa rápida (saída): cada insumo passa pela função que exige a justificativa
    // e carimba quem fez. Entrada segue como sempre.
    if (cartTipo === 'saida') {
      if (!cartMotivo.trim()) { alert('Diga o que aconteceu (ex.: usado na produção, caiu no chão).'); return }
      setSalvandoBaixa(true)
      let erroSaida = null
      for (const x of itens.filter(y => y.origem === 'mat')) {
        const { error } = await supabase.rpc('imprevisto_registrar_mp', {
          p_materia_prima_id: x.id, p_quantidade: x.qtd, p_descricao: cartMotivo.trim(),
        })
        if (error) { erroSaida = error; break }
      }
      setSalvandoBaixa(false)
      if (erroSaida) { alert(erroSaida.message || recadoDeErro(erroSaida, 'lançar')); carregar(); return }
      setShowBaixa(false); carregar()
      return
    }
    const linhasMat = itens.filter(x => x.origem === 'mat').map(x => ({
      empresa_id: empresaId, materia_prima_id: x.id, tipo: cartTipo, quantidade: x.qtd,
      custo_unit: x.unit, valor_total: x.pagoNum,
    }))
    const linhasProd = itens.filter(x => x.origem === 'prod').map(x => ({
      empresa_id: empresaId, produto_id: x.id, tipo: cartTipo, quantidade: x.qtd,
      motivo: 'compra', custo_unit: x.unit, valor_total: x.pagoNum,
    }))
    setSalvandoBaixa(true)
    let erro = null
    if (linhasMat.length) {
      const { error } = await supabase.from('materia_prima_movimentos').insert(linhasMat)
      erro = erro || error
    }
    if (!erro && linhasProd.length) {
      const { error } = await supabase.from('estoque_movimentos').insert(linhasProd)
      erro = erro || error
    }
    if (!erro && cartTipo === 'entrada' && cartAtualizaCusto) {
      for (const x of itens) {
        if (!(x.unit > 0)) continue
        if (x.origem === 'prod') await supabase.from('produtos').update({ preco_custo: x.unit }).eq('id', x.id)
        else await supabase.from('materias_primas').update({ custo: x.unit }).eq('id', x.id)
      }
    }
    setSalvandoBaixa(false)
    if (erro) { alert(recadoDeErro(erro, 'lançar')); return }
    setShowBaixa(false); carregar()
  }

  // ── Fichas técnicas ──────────────────────────────────────────────
  // Quanto custa 1 unidade base (g / ml / un) do que a ficha PRODUZ. É por aqui
  // que uma receita entra dentro da outra: a Coxinha pega o custo da Massa aqui.
  // Calcula na hora (não usa o custo gravado) pra receita de cima acompanhar
  // quando o insumo lá de baixo muda de preço.
  const custoDeFicha = useMemo(() => {
    const memo = new Map()
    function calc(fichaId, caminho = []) {
      if (caminho.includes(fichaId)) return 0        // rede de segurança contra círculo
      if (memo.has(fichaId)) return memo.get(fichaId)
      const f = fichas.find(x => x.id === fichaId)
      if (!f) return 0
      const abaixo = (id) => calc(id, [...caminho, fichaId])
      const total = (itensPorFicha[fichaId] || []).reduce((s, it) => s + custoItem(it, abaixo), 0)
      const rend = emBase(f.rendimento, f.unid_rendimento)
      const valor = rend > 0 ? total / rend : 0
      memo.set(fichaId, valor)
      return valor
    }
    return calc
  }, [fichas, itensPorFicha])

  // O que pode entrar numa linha da receita: insumo comprado OU outra ficha.
  // Fica de fora a própria ficha e quem já usa ela (senão o custo roda em círculo).
  const opcoesIngrediente = useMemo(() => {
    const arr = materias.filter(m => m.ativo).map(m => ({
      key: 'mp:' + m.id, label: m.nome, sub: `${brl(m.custo)} / ${m.unidade}`, tag: 'Insumo',
    }))
    for (const f of fichas) {
      if (fichaEdit && fichaUsa(f.id, fichaEdit.id, itensPorFicha)) continue
      const porUnid = custoDeFicha(f.id) * (FATOR[f.unid_rendimento] || 1)
      arr.push({
        key: 'fi:' + f.id, label: f.nome, tag: 'Receita',
        sub: Number(f.rendimento) > 0 ? `${brl(porUnid)} / ${f.unid_rendimento}` : 'falta o rendimento',
      })
    }
    return arr
  }, [materias, fichas, itensPorFicha, fichaEdit, custoDeFicha])

  // Vincular a ficha a um produto do catálogo ou a um complemento (pra ver margem).
  const opcoesVinculo = useMemo(() => {
    const arr = produtos.map(p => ({ key: 'prod:' + p.id, label: p.nome, tag: 'Produto' }))
    for (const c of complementos) {
      arr.push({
        key: 'comp:' + c.id, tag: 'Complemento',
        label: `${c.grupo ? c.grupo + ' · ' : ''}${c.nome}${c.preco > 0 ? ` (${brl(c.preco)})` : ''}`,
      })
    }
    return arr
  }, [produtos, complementos])

  function abrirNovaFicha() {
    setFichaEdit(null); setFichaForm(emptyFicha); setShowFicha(true)
  }
  function abrirEditarFicha(f) {
    setFichaEdit(f)
    const itens = (itensPorFicha[f.id] || []).map(it => ({
      materia_prima_id: it.materia_prima_id || '',
      ficha_ref_id: it.ficha_ref_id || '',
      nome: it.nome,
      quantidade: String(it.quantidade ?? ''),
      unidade: it.unidade || 'g',
      custo_unit: Number(it.custo_unit || 0),
    }))
    setFichaForm({
      nome: f.nome,
      produto_id: f.produto_id || '',
      complemento_opcao_id: f.complemento_opcao_id || '',
      rendimento: String(f.rendimento ?? ''),
      unid_rendimento: f.unid_rendimento || 'g',
      peso_porcao: String(f.peso_porcao ?? ''),
      unid_porcao: f.unid_porcao || 'g',
      observacoes: f.observacoes || '',
      baixa_estoque: f.baixa_estoque === true,
      itens: itens.length ? itens : [linhaVazia()],
    })
    setShowFicha(true)
  }

  // Ajusta uma linha de ingrediente do form. Ao escolher a matéria-prima,
  // já puxa a unidade e o custo (snapshot) dela.
  function setLinha(idx, patch) {
    setFichaForm(f => {
      const itens = f.itens.map((it, i) => (i === idx ? { ...it, ...patch } : it))
      return { ...f, itens }
    })
  }
  // A linha aceita insumo ("mp:<id>") ou outra ficha como ingrediente ("fi:<id>").
  function escolherIngrediente(idx, key) {
    if (!key) { setLinha(idx, { materia_prima_id: '', ficha_ref_id: '', nome: '', custo_unit: 0 }); return }
    if (key.startsWith('mp:')) {
      const mp = materias.find(m => m.id === key.slice(3))
      if (!mp) return
      setLinha(idx, {
        materia_prima_id: mp.id,
        ficha_ref_id: '',
        nome: mp.nome,
        unidade: mp.unidade,          // começa na mesma unidade da MP (pode trocar)
        custo_unit: custoBase(mp),    // custo por unidade base (snapshot)
      })
      return
    }
    const f = fichas.find(x => x.id === key.slice(3))
    if (!f) return
    setLinha(idx, {
      materia_prima_id: '',
      ficha_ref_id: f.id,
      nome: f.nome,
      unidade: f.unid_rendimento,     // a sub-receita entra na unidade que ela rende
      custo_unit: custoDeFicha(f.id),
    })
  }
  function addLinha() { setFichaForm(f => ({ ...f, itens: [...f.itens, linhaVazia()] })) }
  function removerLinha(idx) {
    setFichaForm(f => ({ ...f, itens: f.itens.length > 1 ? f.itens.filter((_, i) => i !== idx) : f.itens }))
  }
  // Vínculo: o dropdown manda "prod:<id>" ou "comp:<id>" (ou vazio). Só um vale por vez.
  function escolherVinculo(valor) {
    if (valor.startsWith('prod:')) setFichaForm(f => ({ ...f, produto_id: valor.slice(5), complemento_opcao_id: '' }))
    else if (valor.startsWith('comp:')) setFichaForm(f => ({ ...f, complemento_opcao_id: valor.slice(5), produto_id: '' }))
    else setFichaForm(f => ({ ...f, produto_id: '', complemento_opcao_id: '' }))
  }
  const vinculoValor = fichaForm.produto_id ? 'prod:' + fichaForm.produto_id
    : fichaForm.complemento_opcao_id ? 'comp:' + fichaForm.complemento_opcao_id : ''

  async function salvarFicha(e) {
    e.preventDefault()
    if (!fichaForm.nome.trim()) { alert('Dê um nome pra ficha (ex.: Coxinha).'); return }
    setSalvando(true)
    try {
      const dados = {
        empresa_id: empresaId,
        nome: fichaForm.nome.trim(),
        produto_id: fichaForm.produto_id || null,
        complemento_opcao_id: fichaForm.complemento_opcao_id || null,
        rendimento: Number(String(fichaForm.rendimento).replace(',', '.')) || 0,
        unid_rendimento: fichaForm.unid_rendimento,
        peso_porcao: Number(String(fichaForm.peso_porcao).replace(',', '.')) || 0,
        unid_porcao: fichaForm.unid_porcao,
        observacoes: fichaForm.observacoes.trim() || null,
        // Baixa de estoque (mig 0330): ligar agora vale só pras vendas daqui pra frente.
        baixa_estoque: !!fichaForm.baixa_estoque,
        ...(fichaForm.baixa_estoque && !fichaEdit?.baixa_estoque ? { baixa_desde: new Date().toISOString() } : {}),
      }
      let fichaId = fichaEdit?.id
      if (fichaEdit) {
        const { error } = await supabase.from('fichas_tecnicas').update(dados).eq('id', fichaEdit.id)
        if (error) throw error
      } else {
        const { data, error } = await supabase.from('fichas_tecnicas').insert(dados).select('id').single()
        if (error) throw error
        fichaId = data.id
      }
      // Regrava os itens: apaga os antigos e insere os atuais (simples e seguro).
      await supabase.from('ficha_itens').delete().eq('ficha_id', fichaId)
      const linhas = fichaForm.itens
        .filter(it => (it.materia_prima_id || it.ficha_ref_id) && Number(String(it.quantidade).replace(',', '.')) > 0)
        .map(it => ({
          empresa_id: empresaId,
          ficha_id: fichaId,
          materia_prima_id: it.materia_prima_id || null,
          ficha_ref_id: it.ficha_ref_id || null,
          nome: it.nome,
          quantidade: Number(String(it.quantidade).replace(',', '.')) || 0,
          unidade: it.unidade,
          custo_unit: Number(it.custo_unit || 0),
        }))
      if (linhas.length) {
        const { error } = await supabase.from('ficha_itens').insert(linhas)
        if (error) throw error
      }
      setShowFicha(false)
      carregar()
    } catch (err) {
      alert('Erro ao salvar a ficha: ' + (err.message || err))
    } finally {
      setSalvando(false)
    }
  }
  async function excluirFicha(f) {
    // Ficha que é ingrediente de outra não pode sumir: a receita de cima ficaria
    // com um buraco no custo, sem ninguém perceber.
    const usadaPor = fichas.filter(x => (itensPorFicha[x.id] || []).some(it => it.ficha_ref_id === f.id))
    if (usadaPor.length) {
      alert(`Não dá pra excluir "${f.nome}": ela é ingrediente de ${usadaPor.map(x => `"${x.nome}"`).join(', ')}.\n\nTire ela dessa(s) receita(s) primeiro.`)
      return
    }
    if (!confirm(`Excluir a ficha "${f.nome}"?`)) return
    const { error } = await supabase.from('fichas_tecnicas').delete().eq('id', f.id)
    if (error) { alert(recadoDeErro(error, 'excluir')); return }
    carregar()
  }

  // Prévia ao vivo dentro do modal de ficha.
  const previa = useMemo(() => {
    const itens = fichaForm.itens.map(it => ({ ...it, quantidade: Number(String(it.quantidade).replace(',', '.')) || 0 }))
    const prod = produtos.find(p => p.id === fichaForm.produto_id)
    const comp = complementos.find(c => c.id === fichaForm.complemento_opcao_id)
    const preco = prod ? Number(prod.preco_venda || 0) : comp ? comp.preco : 0
    return calcularFicha({
      rendimento: Number(String(fichaForm.rendimento).replace(',', '.')) || 0,
      unid_rendimento: fichaForm.unid_rendimento,
      peso_porcao: Number(String(fichaForm.peso_porcao).replace(',', '.')) || 0,
      unid_porcao: fichaForm.unid_porcao,
    }, itens, preco, custoDeFicha)
  }, [fichaForm, produtos, complementos, custoDeFicha])

  // ── Ingrediente em várias fichas ──
  function abrirLote() {
    setLoteIng(''); setLoteQtd(''); setLoteUnid('g'); setLoteBusca(''); setLoteSel({}); setShowLote(true)
  }
  // Insumo comprado OU receita pronta. Aqui não depende de ficha aberta no editor.
  const opcoesLote = useMemo(() => {
    const arr = materias.filter(m => m.ativo).map(m => ({
      key: 'mp:' + m.id, label: m.nome, sub: `${brl(m.custo)} / ${m.unidade}`, tag: 'Insumo',
    }))
    for (const f of fichas) {
      const porUnid = custoDeFicha(f.id) * (FATOR[f.unid_rendimento] || 1)
      arr.push({ key: 'fi:' + f.id, label: f.nome, tag: 'Receita',
        sub: Number(f.rendimento) > 0 ? `${brl(porUnid)} / ${f.unid_rendimento}` : 'falta o rendimento' })
    }
    return arr
  }, [materias, fichas, custoDeFicha])
  function escolherIngLote(key) {
    setLoteIng(key)
    if (key.startsWith('mp:')) {
      const mp = materias.find(m => m.id === key.slice(3))
      if (mp) setLoteUnid(mp.unidade === 'kg' || mp.unidade === 'g' ? 'g' : mp.unidade === 'L' || mp.unidade === 'ml' ? 'ml' : 'un')
    } else if (key.startsWith('fi:')) {
      const f = fichas.find(x => x.id === key.slice(3))
      if (f) setLoteUnid(f.unid_rendimento)
    }
  }
  // Quem entra na lista: fichas que já existem + produtos do catálogo ainda SEM ficha.
  const candidatosLote = useMemo(() => {
    const ingFichaId = loteIng.startsWith('fi:') ? loteIng.slice(3) : null
    const ingId = loteIng.startsWith('mp:') ? loteIng.slice(3) : null
    const jaTem = (fid) => (itensPorFicha[fid] || []).some(it =>
      ingFichaId ? it.ficha_ref_id === ingFichaId : ingId ? it.materia_prima_id === ingId : false)
    const arr = fichas.map(f => ({
      key: 'fi:' + f.id, nome: f.nome, tipo: 'ficha', jaTem: jaTem(f.id),
      // receita não entra nela mesma nem numa receita que já a contém (custo rodaria em círculo)
      bloqueada: !!ingFichaId && fichaUsa(ingFichaId, f.id, itensPorFicha),
    }))
    const comFicha = new Set(fichas.map(f => f.produto_id).filter(Boolean))
    for (const pr of produtos) if (!comFicha.has(pr.id)) arr.push({ key: 'pr:' + pr.id, nome: pr.nome, tipo: 'novo' })
    return arr
  }, [fichas, produtos, itensPorFicha, loteIng])
  const candidatosVisiveis = useMemo(() => {
    const q = normTxt(loteBusca)
    return candidatosLote.filter(c => !q || normTxt(c.nome).includes(q))
  }, [candidatosLote, loteBusca])
  const qtdLote = numOuNulo(loteQtd)
  const marcadosLote = candidatosLote.filter(c => loteSel[c.key] && !c.bloqueada)

  async function aplicarLote() {
    if (!loteIng) { alert('Escolha o ingrediente.'); return }
    if (!qtdLote) { alert('Digite a quantidade (ex.: 90).'); return }
    if (!marcadosLote.length) { alert('Marque pelo menos um prato.'); return }
    const nFichas = marcadosLote.filter(c => c.tipo === 'ficha')
    const nNovas = marcadosLote.filter(c => c.tipo === 'novo')
    const nome = opcoesLote.find(o => o.key === loteIng)?.label || ''
    const msg = `Colocar ${txtNum(qtdLote, 3)} ${loteUnid} de ${nome}:\n`
      + `• em ${nFichas.length} ficha(s) que já existem` + (nFichas.some(c => c.jaTem) ? ' (onde já tem, a quantidade é trocada)' : '') + '\n'
      + `• criando ${nNovas.length} ficha(s) nova(s) para produtos que ainda não tinham\n\nConfirma?`
    if (!confirm(msg)) return
    const ehReceita = loteIng.startsWith('fi:')
    const refId = loteIng.slice(3)
    const mp = ehReceita ? null : materias.find(m => m.id === refId)
    const custoDe = () => ehReceita ? custoDeFicha(refId) : custoBase(mp)
    const base = (fichaId) => ({
      empresa_id: empresaId, ficha_id: fichaId,
      materia_prima_id: ehReceita ? null : refId, ficha_ref_id: ehReceita ? refId : null,
      nome, quantidade: qtdLote, unidade: loteUnid, custo_unit: custoDe(),
    })
    setSalvandoLote(true)
    try {
      // 1) fichas que já existem: troca a quantidade onde o ingrediente já está, senão acrescenta
      const novasLinhas = []
      for (const c of nFichas) {
        const fid = c.key.slice(3)
        const atual = (itensPorFicha[fid] || []).find(it => ehReceita ? it.ficha_ref_id === refId : it.materia_prima_id === refId)
        if (atual) {
          const { error } = await supabase.from('ficha_itens')
            .update({ quantidade: qtdLote, unidade: loteUnid, custo_unit: custoDe() }).eq('id', atual.id)
          if (error) throw error
        } else novasLinhas.push(base(fid))
      }
      // 2) produtos sem ficha: cria a ficha (1 prato = 1 porção) e já põe o ingrediente
      if (nNovas.length) {
        const { data: criadas, error } = await supabase.from('fichas_tecnicas').insert(nNovas.map(c => {
          const pr = produtos.find(x => x.id === c.key.slice(3))
          return { empresa_id: empresaId, nome: pr?.nome || c.nome, produto_id: pr?.id || null,
            rendimento: 1, unid_rendimento: 'un', peso_porcao: 1, unid_porcao: 'un', baixa_estoque: false }
        })).select('id')
        if (error) throw error
        for (const f of criadas || []) novasLinhas.push(base(f.id))
      }
      if (novasLinhas.length) {
        const { error } = await supabase.from('ficha_itens').insert(novasLinhas)
        if (error) throw error
      }
      setShowLote(false)
      await carregar()
      alert(`Pronto! ${nome} (${txtNum(qtdLote, 3)} ${loteUnid}) entrou em ${marcadosLote.length} prato(s).`
        + (nNovas.length ? `\n\nAs ${nNovas.length} ficha(s) novas só têm esse ingrediente por enquanto: abra cada uma pra completar o resto.` : ''))
    } catch (err) {
      alert('Não consegui terminar: ' + (err.message || err) + '\n\nConfira as fichas antes de repetir.')
      carregar()
    } finally {
      setSalvandoLote(false)
    }
  }

  if (!empresaId) {
    return <div className="card">Selecione uma loja pra usar a Ficha Técnica.</div>
  }

  return (
    <div>
      {aba === 'fichas' ? (
        <div className="page-header">
          <h1>🧮 Ficha Técnica</h1>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            {/* A matéria-prima é cadastrada no Estoque; aqui ela só aparece pra montar a receita. */}
            <button className="btn btn-secondary" onClick={() => navigate('/estoque?aba=agora&item=mp')} title="Cadastro, custo e saldo dos insumos ficam no Estoque">🥩 Matérias-primas</button>
            <button className="btn btn-secondary" onClick={() => navigate('/estoque?aba=agora&item=mp&nova=1')}>+ Cadastrar matéria-prima</button>
            <button className="btn btn-secondary" onClick={abrirLote} title="Põe o mesmo ingrediente (ex.: 90 g de camarão) em vários pratos de uma vez">➕ Ingrediente em várias fichas</button>
            <button className="btn btn-primary" onClick={abrirNovaFicha}>+ Nova ficha</button>
          </div>
        </div>
      ) : (
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', justifyContent: 'flex-end', marginBottom: 12 }}>
          <button className="btn btn-secondary" onClick={() => abrirCarrinho('saida')} title="Baixa por imprevisto (caiu, estragou, venceu) — exige motivo">⚠️ Baixa por imprevisto</button>
          <button className="btn btn-primary" onClick={abrirNovaMateria}>+ Nova matéria-prima</button>
        </div>
      )}

      {error && <div className="card error-text" style={{ marginBottom: 16 }}>{error}</div>}
      {loading && <div className="card">Carregando…</div>}

      {/* ─────────────── ABA: FICHAS ─────────────── */}
      {!loading && aba === 'fichas' && (
        fichas.length === 0 ? (
          <div className="card empty-state">
            <strong>Nenhuma ficha técnica ainda</strong>
            <p>Crie a receita de um produto (ex.: Coxinha) pra saber o custo real de cada porção.</p>
            <button className="btn btn-primary" onClick={abrirNovaFicha} style={{ marginTop: 8 }}>+ Nova ficha</button>
          </div>
        ) : (
          <div className="dashboard-grid">
            {fichas.map(f => {
              const vinc = vinculoDe(f)
              const c = calcularFicha(f, itensPorFicha[f.id] || [], vinc?.preco || 0, custoDeFicha)
              const negativo = c.temVenda && c.lucro < 0
              // Receitas que entram nesta (ex.: a Coxinha leva a Massa).
              const subReceitas = (itensPorFicha[f.id] || []).filter(it => it.ficha_ref_id)
              return (
                <div className="card" key={f.id} style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 8 }}>
                    <div>
                      <div style={{ fontWeight: 700, fontSize: 16 }}>{f.nome}</div>
                      {vinc
                        ? <span className="badge badge-primary" style={{ marginTop: 4 }}>
                            {vinc.tipo === 'complemento' ? '➕' : '🔗'} {vinc.nome}
                            {vinc.tipo === 'complemento' ? ' (complemento)' : ''}
                          </span>
                        : <span className="badge badge-neutral" style={{ marginTop: 4 }}>sem vínculo</span>}
                    </div>
                  </div>

                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 8, marginTop: 4 }}>
                    <div>
                      <div className="label" style={{ fontSize: 11, color: 'var(--text-muted)', fontWeight: 600 }}>RENDEU PRONTO</div>
                      <div style={{ fontWeight: 700 }}>{fmtQtd(f.rendimento, f.unid_rendimento)}</div>
                    </div>
                    <div>
                      <div className="label" style={{ fontSize: 11, color: 'var(--text-muted)', fontWeight: 600 }}>CUSTO P/ FAZER</div>
                      <div style={{ fontWeight: 700 }}>{brl(c.custoTotal)}</div>
                    </div>
                    <div>
                      <div className="label" style={{ fontSize: 11, color: 'var(--text-muted)', fontWeight: 600 }}>
                        CUSTO POR PORÇÃO ({fmtQtd(f.peso_porcao, f.unid_porcao)})
                      </div>
                      <div style={{ fontWeight: 700, fontSize: 18, color: 'var(--primary)' }}>{brl(c.custoPorcao)}</div>
                    </div>
                  </div>

                  {subReceitas.length > 0 && (
                    <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                      🧩 Leva a receita de {subReceitas.map(it => `${it.nome} (${fmtQtd(it.quantidade, it.unidade)})`).join(', ')}
                    </div>
                  )}

                  {c.temVenda && (
                    <div style={{
                      marginTop: 4, padding: '8px 10px', borderRadius: 8,
                      background: negativo ? 'var(--danger-bg)' : 'var(--success-bg)',
                      color: negativo ? 'var(--danger)' : 'var(--success)',
                      fontSize: 13, fontWeight: 600,
                    }}>
                      Vende {brl(c.precoVenda)} · {negativo ? 'Prejuízo' : 'Lucro'} {brl(c.lucro)} ({c.margemPct.toFixed(0)}%)
                    </div>
                  )}

                  <div style={{ display: 'flex', gap: 6, marginTop: 'auto', paddingTop: 8 }}>
                    <button className="btn btn-secondary btn-sm" onClick={() => abrirEditarFicha(f)}>Editar</button>
                    <button className="btn btn-danger btn-sm" onClick={() => excluirFicha(f)}>Excluir</button>
                  </div>
                </div>
              )
            })}
          </div>
        )
      )}

      {/* ─────────────── ABA: MATÉRIAS-PRIMAS ─────────────── */}
      {!loading && aba === 'materias' && (
        materias.length === 0 ? (
          <div className="card empty-state">
            <strong>Nenhuma matéria-prima cadastrada</strong>
            <p>Cadastre os insumos (farinha, frango, margarina…) com o custo. Eles NÃO aparecem no catálogo.</p>
            <button className="btn btn-primary" onClick={abrirNovaMateria} style={{ marginTop: 8 }}>+ Nova matéria-prima</button>
          </div>
        ) : (
          <>
          {/* Total de dinheiro parado em matéria-prima */}
          <div className="card" style={{ marginBottom: 12, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap', border: '2px solid var(--primary)', background: 'var(--bg)', backgroundImage: 'linear-gradient(rgba(124,58,237,.08), rgba(124,58,237,.08))' }}>
            <span style={{ fontSize: 13, fontWeight: 800, color: 'var(--primary)', textTransform: 'uppercase', letterSpacing: 1 }}>💰 Total parado em matérias-primas</span>
            <strong style={{ fontSize: 24, color: 'var(--primary)' }}>{brl(totalMaterias)}</strong>
          </div>
          {/* Busca: pra saber se o insumo já está cadastrado antes de criar de novo */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10, flexWrap: 'wrap' }}>
            <div style={{ position: 'relative', flex: '1 1 260px', minWidth: 0 }}>
              <span style={{ position: 'absolute', left: 10, top: '50%', transform: 'translateY(-50%)', pointerEvents: 'none', opacity: .6 }}>🔎</span>
              <input
                value={buscaMateria}
                onChange={e => setBuscaMateria(e.target.value)}
                placeholder="Procurar matéria-prima (ex.: feijão, óleo, frango)"
                style={{ width: '100%', padding: '10px 34px 10px 32px', borderRadius: 8, border: '1px solid var(--border)', background: 'var(--bg-input, transparent)', color: 'var(--text)', fontSize: 14 }}
              />
              {buscaMateria && (
                <button type="button" onClick={() => setBuscaMateria('')} title="Limpar"
                  style={{ position: 'absolute', right: 6, top: '50%', transform: 'translateY(-50%)', border: 'none', background: 'transparent', color: 'var(--text-muted)', cursor: 'pointer', fontSize: 16, lineHeight: 1, padding: 4 }}>×</button>
              )}
            </div>
            <span style={{ fontSize: 13, color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>
              {buscaMateria
                ? `${materiasFiltradas.length} de ${materias.length}`
                : `${materias.length} cadastrada${materias.length === 1 ? '' : 's'}`}
            </span>
          </div>

          {materiasFiltradas.length === 0 ? (
            <div className="card empty-state">
              <strong>Não achei "{buscaMateria}"</strong>
              <p>Essa matéria-prima ainda não está cadastrada.</p>
              <button className="btn btn-primary" style={{ marginTop: 8 }}
                onClick={() => abrirNovaMateria(buscaMateria)}>+ Cadastrar "{buscaMateria.trim()}"</button>
            </div>
          ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            {gruposMaterias.filter(g => !buscaMateria || g.itens.length > 0).map(g => {
              // Procurando algo = abre tudo que achou; senão respeita o toque dele.
              const aberto = !!buscaMateria || catAberta.has(g.cat)
              const pct = totalMaterias > 0 ? Math.round((g.total / totalMaterias) * 100) : 0
              return (
                <div key={g.cat} className="card" style={{ padding: 0, overflow: 'hidden' }}>
                  <button type="button" aria-expanded={aberto}
                    onClick={() => setCatAberta(s => { const n = new Set(s); n.has(g.cat) ? n.delete(g.cat) : n.add(g.cat); return n })}
                    style={{ width: '100%', display: 'flex', alignItems: 'center', gap: 10, padding: '14px 14px', border: 'none', background: 'transparent', color: 'var(--text)', cursor: 'pointer', textAlign: 'left' }}>
                    <span style={{ fontSize: 24 }}>{iconeCat(g.cat)}</span>
                    <span style={{ flex: 1, minWidth: 0 }}>
                      <span style={{ display: 'block', fontWeight: 800, fontSize: 15 }}>{g.cat}</span>
                      <span style={{ display: 'block', fontSize: 12.5, color: 'var(--text-muted)' }}>
                        {g.itens.length} {g.itens.length === 1 ? 'item' : 'itens'}
                        {!buscaMateria && g.baixos > 0 && <b style={{ color: 'var(--danger, #dc2626)', marginLeft: 8 }}>⚠️ {g.baixos} baixo{g.baixos > 1 ? 's' : ''}</b>}
                      </span>
                    </span>
                    <span style={{ textAlign: 'right' }}>
                      <strong style={{ display: 'block', fontSize: 17 }}>{brl(g.total)}</strong>
                      <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>{pct}% do estoque</span>
                    </span>
                    <span style={{ fontSize: 14, color: 'var(--text-muted)', width: 14 }}>{aberto ? '▾' : '▸'}</span>
                  </button>
                  {aberto && (
                    <div style={{ borderTop: '1px solid var(--border)' }}>
                      {g.itens.map(m => {
                        const saldo = saldoDe(m.id)
                        const valor = saldo * Number(m.custo || 0)
                        const baixo = Number(m.estoque_minimo) > 0 && saldo <= Number(m.estoque_minimo)
                        return (
                          <div key={m.id} style={{ padding: '12px 14px', borderBottom: '1px solid var(--border)' }}>
                            <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, justifyContent: 'space-between' }}>
                              <span style={{ fontWeight: 700, minWidth: 0, overflowWrap: 'anywhere' }}>
                                {m.nome}
                                {!m.ativo && <span className="badge badge-neutral" style={{ marginLeft: 6 }}>inativa</span>}
                              </span>
                              <strong style={{ whiteSpace: 'nowrap' }}>{brl(valor)}</strong>
                            </div>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginTop: 3, fontSize: 13.5 }}>
                              <span style={{ fontWeight: 700, color: saldo < 0 ? 'var(--danger)' : 'var(--text)' }}>{fmtQtd(saldo, m.unidade)}</span>
                              <span style={{ color: 'var(--text-muted)' }}>· {brl(m.custo)} / {m.unidade}</span>
                              {baixo && (
                                <span style={{ padding: '2px 7px', borderRadius: 6, fontSize: 11.5, fontWeight: 700, background: 'rgba(220,38,38,.12)', color: 'var(--danger, #dc2626)' }} title={`Mínimo: ${fmtQtd(Number(m.estoque_minimo), m.unidade)}`}>⚠️ baixo</span>
                              )}
                            </div>
                            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 8 }}>
                              <button className="btn btn-primary btn-sm" onClick={() => abrirMov(m)}>Movimentar</button>
                              <button className="btn btn-secondary btn-sm" onClick={() => abrirEditarMateria(m)}>Editar</button>
                              <button className="btn btn-danger btn-sm" onClick={() => excluirMateria(m)}>Excluir</button>
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
          )}
          </>
        )
      )}

      {/* ─────────────── MODAL: MATÉRIA-PRIMA ─────────────── */}
      {showMateria && (
        <div className="modal-overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) setShowMateria(false) }}>
          <form className="modal" onSubmit={salvarMateria}>
            <h2>{materiaEdit ? 'Editar matéria-prima' : 'Nova matéria-prima'}</h2>
            <div className="form-grid">
              <div className="form-field full">
                <label>Nome</label>
                <input autoFocus placeholder="Ex.: Farinha de trigo" value={materiaForm.nome}
                  onChange={e => setMateriaForm(f => ({ ...f, nome: e.target.value }))}
                  style={materiaRepetida ? { borderColor: 'var(--danger, #dc2626)' } : undefined} />
                {materiaRepetida && (
                  <div style={{
                    marginTop: 6, padding: '8px 10px', borderRadius: 8, fontSize: 13, fontWeight: 600,
                    background: 'var(--danger-bg, rgba(220,38,38,.1))', color: 'var(--danger, #dc2626)',
                    border: '1px solid var(--danger, #dc2626)',
                  }}>
                    ⚠️ Você já tem "{materiaRepetida.nome}" cadastrada
                    {materiaRepetida.ativo ? '' : ' (está pausada)'} — {brl(materiaRepetida.custo)} / {materiaRepetida.unidade}.
                    <div style={{ fontWeight: 400, marginTop: 2 }}>
                      Não cadastre de novo: feche aqui e clique em <strong>Editar</strong> nela, senão o estoque fica dividido em duas.
                    </div>
                  </div>
                )}
              </div>
              <div className="form-field">
                <label>Unidade de compra</label>
                <select value={materiaForm.unidade} onChange={e => setMateriaForm(f => ({ ...f, unidade: e.target.value }))}>
                  {UNIDADES.map(u => <option key={u} value={u}>{u}</option>)}
                </select>
              </div>
              <div className="form-field">
                <label>Custo por {materiaForm.unidade} (R$)</label>
                <input inputMode="decimal" placeholder={materiaUnit != null ? brl(materiaUnit) : 'Ex.: 5,00'} value={materiaForm.custo}
                  onChange={e => setMateriaForm(f => ({ ...f, custo: e.target.value }))} />
                {materiaUnit != null && !materiaForm.custo && (
                  <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>Vai entrar com {brl(materiaUnit)}, tirado da compra abaixo.</span>
                )}
              </div>
              <div className="form-field full">
                <label>Categoria</label>
                {/* Categoria própria da loja (ex.: "Temperos" 🌿, mig 0417): fica gravada no insumo e passa a
                    aparecer pros outros. No dinheiro (rateio da nota) o insumo continua caindo numa categoria padrão. */}
                <select value={novaCat ? '__nova__' : materiaForm.categoria} onChange={e => {
                  if (e.target.value === '__nova__') { setNovaCat({ nome: '', icone: '🌿' }); return }
                  setNovaCat(null)
                  setMateriaForm(f => ({ ...f, categoria: e.target.value }))
                }}>
                  <option value="">{materiaEdit ? SEM_CATEGORIA : 'Automática (pelo nome)'}</option>
                  {CATEGORIAS_INSUMO.map(c => <option key={c} value={c}>{ICONE_CATEGORIA[c]} {c}</option>)}
                  {[...new Set([...catProprias.map(c => c.nome), ...materias.map(m => m.categoria), materiaForm.categoria])]
                    .filter(c => c && !CATEGORIAS_INSUMO.includes(c)).sort()
                    .map(c => <option key={c} value={c}>{iconeCat(c)} {c}</option>)}
                  <option value="__nova__">➕ Criar categoria nova…</option>
                </select>
                {novaCat && (
                  <div style={{ marginTop: 8, padding: 12, borderRadius: 10, border: '1px solid var(--border)', background: 'var(--bg)' }}>
                    <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 10 }}>
                      <span style={{ fontSize: 26, lineHeight: 1 }}>{novaCat.icone}</span>
                      <input autoFocus placeholder="Nome (ex.: Temperos)" maxLength={40} value={novaCat.nome}
                        onChange={e => setNovaCat(n => ({ ...n, nome: e.target.value }))} style={{ flex: 1 }} />
                    </div>
                    <div style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 6 }}>Escolha a figurinha:</div>
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(38px, 1fr))', gap: 4, marginBottom: 10 }}>
                      {FIGURINHAS_CATEGORIA.map(f => (
                        <button key={f} type="button" onClick={() => setNovaCat(n => ({ ...n, icone: f }))} aria-label={`Figurinha ${f}`}
                          style={{ fontSize: 22, padding: '4px 0', borderRadius: 8, cursor: 'pointer',
                            border: novaCat.icone === f ? '2px solid var(--primary)' : '1px solid transparent',
                            background: novaCat.icone === f ? 'var(--primary-bg, rgba(124,58,237,.1))' : 'transparent' }}>
                          {f}
                        </button>
                      ))}
                    </div>
                    <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
                      <button type="button" className="btn btn-secondary btn-sm" onClick={() => setNovaCat(null)}>Cancelar</button>
                      <button type="button" className="btn btn-primary btn-sm" onClick={criarCategoria}>Criar categoria</button>
                    </div>
                  </div>
                )}
              </div>
              <div className="form-field">
                <label>Estoque mínimo ({materiaForm.unidade})</label>
                <input inputMode="decimal" placeholder="Ex.: 10 (0 = não avisar)" value={materiaForm.estoque_minimo}
                  onChange={e => setMateriaForm(f => ({ ...f, estoque_minimo: e.target.value }))} />
                <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>Quando o saldo chegar nesse número, o assistente do WhatsApp avisa que está acabando.</span>
              </div>
              {/* Cadastrar e dar entrada no mesmo clique: quem acabou de chegar da
                  feira com um item novo não quer fazer as duas coisas separadas. */}
              {!materiaEdit && (
                <div className="form-field full">
                  <div style={{ border: '1.5px dashed var(--border)', borderRadius: 10, padding: '10px 12px' }}>
                    <div style={{ fontWeight: 700, fontSize: 13.5, marginBottom: 2 }}>🛒 Já comprei — lançar a entrada de hoje</div>
                    <div style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 8 }}>
                      Preencha e o insumo já nasce com esse estoque e essa compra no dia de hoje. Deixe vazio se é só cadastro.
                    </div>
                    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                      <div style={{ flex: '1 1 130px' }}>
                        <label style={{ display: 'block', fontSize: 12, color: 'var(--text-muted)', marginBottom: 3 }}>Quantidade ({materiaForm.unidade})</label>
                        <input inputMode="decimal" placeholder={`Ex.: 10`} value={materiaForm.quantidade}
                          onChange={e => setMateriaForm(f => ({ ...f, quantidade: e.target.value }))}
                          style={{ width: '100%' }} />
                      </div>
                      <div style={{ flex: '1 1 130px' }}>
                        <label style={{ display: 'block', fontSize: 12, color: 'var(--text-muted)', marginBottom: 3 }}>Quanto pagou (R$)</label>
                        <input inputMode="decimal" placeholder="Ex.: 50,00" value={materiaForm.pago}
                          onChange={e => setMateriaForm(f => ({ ...f, pago: e.target.value }))}
                          style={{ width: '100%' }} />
                      </div>
                    </div>
                    {materiaUnit != null && (
                      <div style={{ fontSize: 12.5, color: 'var(--text-muted)', marginTop: 8 }}>
                        Sai a <strong style={{ color: 'var(--text)' }}>{brl(materiaUnit)}</strong> por {materiaForm.unidade} — vira o custo do cadastro e aparece na aba Compras de hoje.
                      </div>
                    )}
                  </div>
                </div>
              )}
              <div className="form-field full">
                <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
                  <input type="checkbox" style={{ width: 'auto' }} checked={materiaForm.ativo}
                    onChange={e => setMateriaForm(f => ({ ...f, ativo: e.target.checked }))} />
                  Ativa (aparece na lista pra montar fichas)
                </label>
              </div>
            </div>
            <div className="modal-actions">
              <button type="button" className="btn btn-secondary" onClick={() => setShowMateria(false)}>Cancelar</button>
              <button type="submit" className="btn btn-primary" disabled={salvandoMateria}>{salvandoMateria ? 'Salvando…' : 'Salvar'}</button>
            </div>
          </form>
        </div>
      )}

      {/* ─────────────── MODAL: MOVIMENTAR ESTOQUE DA MATÉRIA-PRIMA ─────────────── */}
      {showMov && movMateria && (
        <div className="modal-overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) setShowMov(false) }}>
          <form className="modal" onSubmit={salvarMov}>
            <h2>Estoque · {movMateria.nome}</h2>
            <div style={{ fontSize: 13, color: 'var(--text-muted)', marginBottom: 12 }}>
              Saldo atual: <strong>{fmtQtd(saldoDe(movMateria.id), movMateria.unidade)}</strong> · valor {brl(saldoDe(movMateria.id) * Number(movMateria.custo || 0))}
            </div>

            <div style={{ display: 'flex', gap: 6, marginBottom: 12 }}>
              {[['entrada', '⬆️ Comprei'], ['saida', '⚠️ Baixa (imprevisto)'], ['ajuste', '✏️ Acertar']].map(([id, lb]) => (
                <button key={id} type="button" onClick={() => setMovTipo(id)}
                  style={{ flex: 1, padding: '9px 0', borderRadius: 8, cursor: 'pointer', fontWeight: 700, fontSize: 13,
                    border: `1.5px solid ${movTipo === id ? 'var(--primary)' : 'var(--border)'}`,
                    background: movTipo === id ? 'rgba(124,58,237,.1)' : 'transparent', color: 'var(--text)' }}>
                  {lb}
                </button>
              ))}
            </div>

            <div className="form-field full">
              <label>{movTipo === 'ajuste' ? `Quantidade contada agora (${movMateria.unidade})` : `Quantidade (${movMateria.unidade})`}</label>
              <input autoFocus inputMode="decimal" placeholder={`Ex.: 5,66 (em ${movMateria.unidade})`} value={movTrio.qtdTxt}
                onChange={e => setMovCampo('qtd', e.target.value)} />
              <span style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 6, display: 'block' }}>
                {movTipo === 'entrada' && 'Entra no estoque (compra de insumo).'}
                {movTipo === 'saida' && 'Sai do estoque e vai pro prejuízo do dia, com o seu nome e a hora.'}
                {movTipo === 'ajuste' && 'Acerta o saldo pro que você contou (grava só a diferença).'}
              </span>
            </div>

            {movTipo === 'saida' && (
              <div className="form-field full" style={{ marginTop: 10 }}>
                <label>O que aconteceu? (obrigatório)</label>
                <input placeholder="Ex.: caiu no chão, joguei fora" value={movMotivo}
                  onChange={e => setMovMotivo(e.target.value)} />
              </div>
            )}

            {/* Preço pago: fica gravado NESTA compra, então dá pra ver depois
                quanto se gastou no dia e como o preço do insumo foi mudando.
                Dois campos preenchidos resolvem o terceiro — inclusive a
                quantidade, pra quem só sabe o total que pagou. */}
            {movTipo === 'entrada' && (
              <div className="form-field full" style={{ marginTop: 10 }}>
                <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                  <div style={{ flex: '1 1 130px' }}>
                    <label>Preço por {movMateria.unidade} (R$)</label>
                    <input inputMode="decimal" placeholder="Ex.: 2,99" value={movTrio.unitTxt}
                      onChange={e => setMovCampo('unit', e.target.value)} style={{ width: '100%' }} />
                  </div>
                  <div style={{ flex: '1 1 130px' }}>
                    <label>Paguei no total (R$)</label>
                    <input inputMode="decimal" placeholder="Ex.: 17,00" value={movTrio.totalTxt}
                      onChange={e => setMovCampo('total', e.target.value)} style={{ width: '100%' }} />
                  </div>
                </div>
                {movUnit != null ? (
                  <span style={{ fontSize: 12.5, color: 'var(--text-muted)', marginTop: 6, display: 'block' }}>
                    Sai a <strong style={{ color: 'var(--text)' }}>{brl(movUnit)}</strong> por {movMateria.unidade}
                    {Number(movMateria.custo) > 0 && Math.abs(movUnit - Number(movMateria.custo)) > 0.004 && (
                      <> · antes estava {brl(movMateria.custo)}{' '}
                        <strong style={{ color: movUnit > Number(movMateria.custo) ? 'var(--danger, #dc2626)' : 'var(--success, #16a34a)' }}>
                          ({movUnit > Number(movMateria.custo) ? '▲ subiu' : '▼ baixou'})
                        </strong>
                      </>
                    )}
                  </span>
                ) : (
                  <span style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 6, display: 'block' }}>
                    Preencha dois dos três (quantidade, preço, total) que o outro sai sozinho.
                    Deixe tudo vazio se não souber — a entrada é gravada do mesmo jeito, só sem o valor.
                  </span>
                )}
                {movUnit != null && (
                  <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', marginTop: 8, fontSize: 13 }}>
                    <input type="checkbox" style={{ width: 'auto' }} checked={movAtualizaCusto}
                      onChange={e => setMovAtualizaCusto(e.target.checked)} />
                    Atualizar o custo do cadastro pra {brl(movUnit)} (a ficha técnica passa a usar esse)
                  </label>
                )}
              </div>
            )}

            <div className="modal-actions">
              <button type="button" className="btn btn-secondary" onClick={() => setShowMov(false)}>Cancelar</button>
              <button type="submit" className="btn btn-primary" disabled={savingMov}>{savingMov ? 'Salvando…' : 'Confirmar'}</button>
            </div>
          </form>
        </div>
      )}

      {/* ─────────────── MODAL: BAIXA RÁPIDA (carrinho) ─────────────── */}
      {showBaixa && (
        <div className="modal-overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) setShowBaixa(false) }}>
          <div className="modal modal-lg" style={{ maxWidth: 660, width: '100%', maxHeight: '90vh', display: 'flex', flexDirection: 'column' }}>
            <h2>{cartTipo === 'entrada' ? '⬆️ Dar entrada rápida (o que chegou)' : '⚠️ Baixa por imprevisto (insumos)'}</h2>
            <p style={{ fontSize: 12.5, color: 'var(--text-muted)', margin: '0 0 10px' }}>
              {cartTipo === 'entrada'
                ? 'Insumo e produto de revenda na mesma lista — toque pra adicionar e lance tudo de uma vez. Cada um vai pro estoque certo.'
                : 'Toque no insumo pra adicionar, ajuste a quantidade e dê baixa em todos de uma vez.'}
            </p>
            <input autoFocus placeholder={cartTipo === 'entrada' ? 'Buscar (ex.: feijao, coca, agua)...' : 'Buscar insumo (ex.: feijao)...'} value={baixaBusca}
              onChange={e => setBaixaBusca(e.target.value)}
              style={{ marginBottom: 10, padding: '10px 12px', borderRadius: 8, border: '1px solid var(--border)', background: 'var(--bg)', color: 'var(--text)' }} />

            <div style={{ display: 'flex', gap: 14, flex: 1, minHeight: 0, flexWrap: 'wrap' }}>
              {/* Lista de insumos (toca pra adicionar) */}
              <div style={{ flex: '1 1 240px', minWidth: 0, maxHeight: 340, overflowY: 'auto', border: '1px solid var(--border)', borderRadius: 8 }}>
                {/* Chegou uma coisa que não está cadastrada: cadastra e joga no
                    carrinho aqui mesmo, sem fechar a tela e começar de novo. */}
                {cartTipo === 'entrada' && baixaBusca.trim() && !opcoesCarrinho.some(o => normTxt(o.nome) === normTxt(baixaBusca)) && (
                  <div style={{ padding: 10, borderBottom: '1px solid var(--border)', background: 'var(--surface-hover, rgba(124,58,237,.06))' }}>
                    <div style={{ fontSize: 12.5, color: 'var(--text-muted)', marginBottom: 6 }}>Não achou? Cadastre como <strong>insumo</strong> (produto novo é no Catálogo):</div>
                    <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                      <strong style={{ fontSize: 13.5 }}>{baixaBusca.trim()}</strong>
                      <select value={novoUnid} onChange={e => setNovoUnid(e.target.value)}
                        style={{ padding: '4px 6px', borderRadius: 6, border: '1px solid var(--border)', background: 'var(--bg)', color: 'var(--text)', fontSize: 13 }}>
                        {UNIDADES.map(u => <option key={u} value={u}>{u}</option>)}
                      </select>
                      <button type="button" className="btn btn-primary btn-sm" disabled={criandoNoCarrinho}
                        onClick={cadastrarNoCarrinho}>
                        {criandoNoCarrinho ? 'Criando…' : '+ Cadastrar e adicionar'}
                      </button>
                    </div>
                  </div>
                )}
                {baixaFiltradas.length === 0 && !baixaBusca.trim() ? (
                  <div style={{ padding: 12, color: 'var(--text-muted)', fontSize: 13 }}>Nada cadastrado ainda. Crie em "+ Nova matéria-prima".</div>
                ) : baixaFiltradas.map(o => (
                  <button key={o.key} type="button" onClick={() => addBaixa(o)}
                    style={{ display: 'flex', width: '100%', justifyContent: 'space-between', alignItems: 'center', gap: 8, padding: '10px 12px', border: 'none', borderBottom: '1px solid var(--border)', background: 'transparent', color: 'var(--text)', cursor: 'pointer', textAlign: 'left', fontSize: 14 }}>
                    <span style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                      {/* A etiqueta evita o erro de lançar a água no lugar errado. */}
                      <span style={{ fontSize: 10, fontWeight: 800, padding: '2px 5px', borderRadius: 5, whiteSpace: 'nowrap',
                        background: o.origem === 'prod' ? 'rgba(37,99,235,.14)' : 'rgba(22,163,74,.14)',
                        color: o.origem === 'prod' ? '#2563eb' : '#15803d' }}>
                        {o.origem === 'prod' ? 'PRODUTO' : 'INSUMO'}
                      </span>
                      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{o.nome}</span>
                    </span>
                    <span style={{ color: o.saldo <= 0 ? 'var(--danger)' : 'var(--text-muted)', fontSize: 12, whiteSpace: 'nowrap' }}>tem {fmtQtd(o.saldo, o.unidade)}</span>
                  </button>
                ))}
              </div>

              {/* Carrinho de baixa */}
              <div style={{ flex: '1 1 240px', minWidth: 0 }}>
                <div style={{ fontWeight: 700, fontSize: 14, marginBottom: 6 }}>{cartTipo === 'entrada' ? 'Vai dar entrada' : 'Vai dar baixa'}</div>
                {baixaCart.length === 0 ? (
                  <div style={{ color: 'var(--text-muted)', fontSize: 13 }}>Toque num item à esquerda.</div>
                ) : cartComPreco.map(x => (
                  <div key={x.key} style={{ padding: '7px 0', borderBottom: '1px solid var(--border)' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      <div style={{ flex: 1, minWidth: 0, fontSize: 14, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {x.origem === 'prod' && <span title="Produto de revenda" style={{ color: '#2563eb', fontWeight: 800, fontSize: 11 }}>▪ </span>}
                        {x.nome}
                      </div>
                      <button type="button" onClick={() => mudarBaixaQtd(x.key, -1)} style={stepBtn}>−</button>
                      <input inputMode="decimal" value={x.qtdTxt} onChange={e => setBaixaCampo(x.key, 'qtd', e.target.value)}
                        style={{ width: 60, textAlign: 'center', padding: '5px 4px', borderRadius: 6, border: '1px solid var(--border)', background: 'var(--bg)', color: 'var(--text)' }} />
                      <span style={{ fontSize: 11, color: 'var(--text-muted)', width: 24 }}>{x.unidade}</span>
                      <button type="button" onClick={() => mudarBaixaQtd(x.key, +1)} style={stepBtn}>+</button>
                      <button type="button" onClick={() => removerBaixa(x.key)} className="btn btn-danger btn-sm" style={{ padding: '4px 8px' }}>✕</button>
                    </div>
                    {/* Só na entrada: preço por unidade e total pago. Preencheu dois,
                        o terceiro sai sozinho — inclusive a quantidade. */}
                    {cartTipo === 'entrada' && (
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 4, paddingLeft: 2, flexWrap: 'wrap' }}>
                        <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>R$/{x.unidade}</span>
                        <input inputMode="decimal" placeholder="preço" value={x.unitTxt ?? ''}
                          onChange={e => setBaixaCampo(x.id, 'unit', e.target.value)}
                          style={{ width: 66, padding: '4px 6px', borderRadius: 6, border: '1px solid var(--border)', background: 'var(--bg)', color: 'var(--text)', fontSize: 13 }} />
                        <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>paguei R$</span>
                        <input inputMode="decimal" placeholder="total" value={x.totalTxt ?? ''}
                          onChange={e => setBaixaCampo(x.id, 'total', e.target.value)}
                          style={{ width: 72, padding: '4px 6px', borderRadius: 6, border: '1px solid var(--border)', background: 'var(--bg)', color: 'var(--text)', fontSize: 13 }} />
                      </div>
                    )}
                  </div>
                ))}
                {cartTipo === 'entrada' && cartTotal > 0 && (
                  <div style={{ marginTop: 10, display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontWeight: 800, fontSize: 15 }}>
                    <span>Total da compra</span><span style={{ color: 'var(--primary)' }}>{brl(cartTotal)}</span>
                  </div>
                )}
                {cartTipo === 'entrada' && cartTotal > 0 && (
                  <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', marginTop: 8, fontSize: 12.5, color: 'var(--text-muted)' }}>
                    <input type="checkbox" style={{ width: 'auto' }} checked={cartAtualizaCusto}
                      onChange={e => setCartAtualizaCusto(e.target.checked)} />
                    Atualizar o custo dos insumos com o preço que paguei agora
                  </label>
                )}
              </div>
            </div>

            {cartTipo === 'saida' && (
              <div className="form-field full" style={{ marginTop: 10 }}>
                <label>O que aconteceu? (obrigatório)</label>
                <input placeholder="Ex.: caiu no chão, joguei fora" value={cartMotivo}
                  onChange={e => setCartMotivo(e.target.value)} />
              </div>
            )}

            <div className="modal-actions">
              <button type="button" className="btn btn-secondary" onClick={() => setShowBaixa(false)}>Cancelar</button>
              <button type="button" className="btn btn-primary" onClick={confirmarBaixa} disabled={salvandoBaixa || baixaCart.length === 0}>
                {salvandoBaixa ? 'Salvando…' : `${cartTipo === 'entrada' ? 'Dar entrada' : 'Dar baixa'} (${baixaCart.length})`}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ─────────────── MODAL: INGREDIENTE EM VÁRIAS FICHAS ─────────────── */}
      {showLote && (
        <div className="modal-overlay" onMouseDown={(e) => { if (e.target === e.currentTarget && !salvandoLote) setShowLote(false) }}>
          <div className="modal modal-lg">
            <h2>Ingrediente em várias fichas</h2>
            <div style={{ fontSize: 12.5, color: 'var(--text-muted)', marginBottom: 12 }}>
              Escolha o ingrediente e a quantidade que vai em <strong>1 prato</strong>, marque os pratos e aplique.
              Onde o prato ainda não tem ficha, ela é criada na hora.
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 90px 80px', gap: 8, alignItems: 'end' }}>
              <div className="form-field">
                <label>Ingrediente</label>
                <BuscaSelect opcoes={opcoesLote} value={loteIng} onChange={escolherIngLote}
                  placeholder="Digite o nome (ex.: camarao)…" vazioLabel="— escolher —"
                  semResultado="Não achei esse insumo nem receita." />
              </div>
              <div className="form-field">
                <label>Quantidade</label>
                <input inputMode="decimal" placeholder="Ex.: 90" value={loteQtd} onChange={e => setLoteQtd(e.target.value)} />
              </div>
              <div className="form-field">
                <label>Unidade</label>
                <select value={loteUnid} onChange={e => setLoteUnid(e.target.value)}>
                  {UNIDADES.map(u => <option key={u} value={u}>{u}</option>)}
                </select>
              </div>
            </div>

            <div style={{ margin: '16px 0 6px', fontWeight: 700 }}>Em quais pratos?</div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 8 }}>
              <input placeholder="Procurar prato (ex.: executivo)" value={loteBusca} onChange={e => setLoteBusca(e.target.value)}
                style={{ flex: '1 1 200px', padding: '9px 10px', border: '1px solid var(--border)', borderRadius: 6, background: 'var(--bg)', color: 'var(--text)' }} />
              <button type="button" className="btn btn-secondary btn-sm"
                onClick={() => setLoteSel(s => { const n = { ...s }; for (const c of candidatosVisiveis) if (!c.bloqueada) n[c.key] = true; return n })}>
                Marcar os que aparecem
              </button>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => setLoteSel({})}>Limpar</button>
            </div>
            <div style={{ maxHeight: 300, overflowY: 'auto', border: '1px solid var(--border)', borderRadius: 8 }}>
              {candidatosVisiveis.length === 0 && (
                <div style={{ padding: 12, fontSize: 13, color: 'var(--text-muted)' }}>Nenhum prato com esse nome.</div>
              )}
              {candidatosVisiveis.slice(0, 300).map(c => (
                <label key={c.key} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '9px 12px', borderBottom: '1px solid var(--border)', cursor: c.bloqueada ? 'not-allowed' : 'pointer', opacity: c.bloqueada ? .45 : 1, textTransform: 'none', letterSpacing: 0, fontWeight: 400 }}>
                  <input type="checkbox" disabled={c.bloqueada} checked={!!loteSel[c.key] && !c.bloqueada}
                    onChange={e => setLoteSel(s => ({ ...s, [c.key]: e.target.checked }))} />
                  <span style={{ flex: 1, fontWeight: 600 }}>{c.nome}</span>
                  {c.tipo === 'novo' && <span className="badge badge-neutral">sem ficha — será criada</span>}
                  {c.tipo === 'ficha' && c.jaTem && <span className="badge badge-warning">já leva — troca a quantidade</span>}
                  {c.bloqueada && <span className="badge badge-neutral">não pode (custo em círculo)</span>}
                </label>
              ))}
            </div>

            <div className="modal-actions">
              <button type="button" className="btn btn-secondary" onClick={() => setShowLote(false)} disabled={salvandoLote}>Cancelar</button>
              <button type="button" className="btn btn-primary" onClick={aplicarLote} disabled={salvandoLote || !loteIng || !qtdLote || marcadosLote.length === 0}>
                {salvandoLote ? 'Aplicando…' : `Aplicar em ${marcadosLote.length} prato(s)`}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ─────────────── MODAL: FICHA TÉCNICA ─────────────── */}
      {showFicha && (
        <div className="modal-overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) setShowFicha(false) }}>
          <form className="modal modal-lg" onSubmit={salvarFicha}>
            <h2>{fichaEdit ? 'Editar ficha técnica' : 'Nova ficha técnica'}</h2>

            <div className="form-grid">
              <div className="form-field">
                <label>Nome da ficha</label>
                <input autoFocus placeholder="Ex.: Coxinha" value={fichaForm.nome}
                  onChange={e => setFichaForm(f => ({ ...f, nome: e.target.value }))} />
              </div>
              <div className="form-field">
                <label>Vincular a (opcional)</label>
                <BuscaSelect opcoes={opcoesVinculo} value={vinculoValor} onChange={escolherVinculo}
                  placeholder="Digite pra buscar (ex.: coxinha)…" vazioLabel="— não vincular —" />
              </div>
            </div>

            {/* Ingredientes */}
            <div style={{ margin: '18px 0 2px', fontWeight: 700 }}>O que leva</div>
            <div style={{ fontSize: 12.5, color: 'var(--text-muted)', marginBottom: 8 }}>
              Digite o nome que a lista já filtra. Pode ser um insumo (farinha) ou
              outra ficha pronta (ex.: a massa que você já cadastrou).
            </div>
            {materias.length === 0 && (
              <div className="badge badge-warning" style={{ display: 'block', padding: 10, marginBottom: 8 }}>
                Cadastre matérias-primas primeiro (aba "Matérias-primas").
              </div>
            )}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {fichaForm.itens.map((it, idx) => (
                <div key={idx} style={{ display: 'grid', gridTemplateColumns: '1fr 80px 70px 90px 34px', gap: 6, alignItems: 'center' }}>
                  <BuscaSelect
                    opcoes={opcoesIngrediente}
                    value={it.ficha_ref_id ? 'fi:' + it.ficha_ref_id : it.materia_prima_id ? 'mp:' + it.materia_prima_id : ''}
                    onChange={key => escolherIngrediente(idx, key)}
                    placeholder="Digite o nome (ex.: feijao)…"
                    vazioLabel="— tirar —"
                    semResultado="Não achei esse insumo nem receita." />
                  <input inputMode="decimal" placeholder="Qtd" value={it.quantidade}
                    onChange={e => setLinha(idx, { quantidade: e.target.value })}
                    style={{ padding: '9px 10px', border: '1px solid var(--border)', borderRadius: 6, background: 'var(--bg)', color: 'var(--text)' }} />
                  <select value={it.unidade} onChange={e => setLinha(idx, { unidade: e.target.value })}
                    style={{ padding: '9px 6px', border: '1px solid var(--border)', borderRadius: 6, background: 'var(--bg)', color: 'var(--text)' }}>
                    {UNIDADES.map(u => <option key={u} value={u}>{u}</option>)}
                  </select>
                  <div style={{ fontSize: 13, fontWeight: 600, textAlign: 'right', color: 'var(--text-muted)' }}>
                    {brl(custoItem({ ...it, quantidade: Number(String(it.quantidade).replace(',', '.')) || 0 }, custoDeFicha))}
                  </div>
                  <button type="button" className="btn btn-danger btn-sm" onClick={() => removerLinha(idx)} title="Remover"
                    style={{ padding: '6px 8px' }}>✕</button>
                </div>
              ))}
            </div>
            <button type="button" className="btn btn-secondary btn-sm" onClick={addLinha} style={{ marginTop: 8 }}>+ Adicionar matéria-prima</button>

            {/* Rendimento e porção */}
            <div className="form-grid" style={{ marginTop: 18 }}>
              <div className="form-field">
                <label>Rendeu quanto pronto?</label>
                <div style={{ display: 'flex', gap: 6 }}>
                  <input inputMode="decimal" placeholder="Ex.: 5000" value={fichaForm.rendimento}
                    onChange={e => setFichaForm(f => ({ ...f, rendimento: e.target.value }))} style={{ flex: 1 }} />
                  <select value={fichaForm.unid_rendimento} onChange={e => setFichaForm(f => ({ ...f, unid_rendimento: e.target.value }))} style={{ width: 80 }}>
                    {UNIDADES.map(u => <option key={u} value={u}>{u}</option>)}
                  </select>
                </div>
              </div>
              <div className="form-field">
                <label>Peso/tamanho de cada porção</label>
                <div style={{ display: 'flex', gap: 6 }}>
                  <input inputMode="decimal" placeholder="Ex.: 100" value={fichaForm.peso_porcao}
                    onChange={e => setFichaForm(f => ({ ...f, peso_porcao: e.target.value }))} style={{ flex: 1 }} />
                  <select value={fichaForm.unid_porcao} onChange={e => setFichaForm(f => ({ ...f, unid_porcao: e.target.value }))} style={{ width: 80 }}>
                    {UNIDADES.map(u => <option key={u} value={u}>{u}</option>)}
                  </select>
                </div>
              </div>
              <div className="form-field full">
                <label>Observações (opcional)</label>
                <input placeholder="Ex.: modo de preparo, rendimento aproximado…" value={fichaForm.observacoes}
                  onChange={e => setFichaForm(f => ({ ...f, observacoes: e.target.value }))} />
              </div>
              <div className="form-field full">
                <label style={{ display: 'flex', alignItems: 'flex-start', gap: 8, cursor: 'pointer', textTransform: 'none', letterSpacing: 0 }}>
                  <input type="checkbox" checked={!!fichaForm.baixa_estoque} style={{ marginTop: 3 }}
                    onChange={e => setFichaForm(f => ({ ...f, baixa_estoque: e.target.checked }))} />
                  <span>
                    <strong>Dar baixa no estoque das matérias-primas a cada venda</strong>
                    <span style={{ display: 'block', fontSize: 12, color: 'var(--text-muted)', fontWeight: 400 }}>
                      Cada vez que o produto vinculado sair (Loja Online, balcão, mesa, robô, iFood), a quantidade dos ingredientes
                      abaixo é descontada do estoque da aba Matérias-primas. Cancelou o pedido, volta sozinho.
                    </span>
                  </span>
                </label>
              </div>
            </div>

            {/* Prévia do cálculo */}
            <div className="card" style={{ marginTop: 16, background: 'var(--bg)' }}>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
                <div>
                  <div style={{ fontSize: 11, color: 'var(--text-muted)', fontWeight: 700 }}>CUSTO TOTAL PRA FAZER</div>
                  <div style={{ fontSize: 20, fontWeight: 700 }}>{brl(previa.custoTotal)}</div>
                </div>
                <div>
                  <div style={{ fontSize: 11, color: 'var(--text-muted)', fontWeight: 700 }}>CUSTO POR PORÇÃO</div>
                  <div style={{ fontSize: 20, fontWeight: 700, color: 'var(--primary)' }}>{brl(previa.custoPorcao)}</div>
                </div>
              </div>
              <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 6 }}>
                Rendeu {fmtQtd(fichaForm.rendimento, fichaForm.unid_rendimento)} → porção de {fmtQtd(fichaForm.peso_porcao, fichaForm.unid_porcao)} · custo por {fichaForm.unid_rendimento}: {brl4(previa.custoPorBase)}
              </div>
              {previa.temVenda && (
                <div style={{
                  marginTop: 10, padding: '8px 10px', borderRadius: 8, fontWeight: 700,
                  background: previa.lucro < 0 ? 'var(--danger-bg)' : 'var(--success-bg)',
                  color: previa.lucro < 0 ? 'var(--danger)' : 'var(--success)',
                }}>
                  Vende {brl(previa.precoVenda)} · {previa.lucro < 0 ? 'Prejuízo' : 'Lucro'} {brl(previa.lucro)} · margem {previa.margemPct.toFixed(0)}%
                </div>
              )}
            </div>

            <div className="modal-actions">
              <button type="button" className="btn btn-secondary" onClick={() => setShowFicha(false)}>Cancelar</button>
              <button type="submit" className="btn btn-primary" disabled={salvando}>{salvando ? 'Salvando…' : 'Salvar ficha'}</button>
            </div>
          </form>
        </div>
      )}
    </div>
  )
}
