import { useCallback, useEffect, useRef, useState } from 'react'
import CortadorFoto from '../components/CortadorFoto'
import React from 'react'
import { blocosDeOpcoes } from '../lib/complementos'
import { supabase, fetchAll } from '../lib/supabaseClient'
import { useConfirmar } from '../hooks/useConfirmar'
import { useAuth } from '../hooks/useAuth'
import { useIfoodAtivo } from '../hooks/useIfoodAtivo'
import PrecoEditavel from '../components/PrecoEditavel'
import ImportarCardapioFoto from '../components/ImportarCardapioFoto'
import { useNavigate, useSearchParams } from 'react-router-dom'
import '../components/Page.css'

const PAGE_SIZE = 50

// Dias da semana no padrão do JavaScript e do Postgres: 0=domingo ... 6=sábado.
const DIAS_SEMANA = ['D', 'S', 'T', 'Q', 'Q', 'S', 'S']
const DIAS_NOME = ['Domingo', 'Segunda', 'Terça', 'Quarta', 'Quinta', 'Sexta', 'Sábado']

// Normaliza pra busca: tira acento, deixa minúsculo e sem espaços nas pontas.
// Assim "feijao" acha "Feijão" e "macarrao" acha "Macarrão".
const norm = (s) => (s ?? '').normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase().trim()

// eslint-disable-next-line no-unused-vars
const EMBALAGENS = ['unidade', 'lata', 'garrafa', 'caixa', 'fardo']

// Celular? Só nele faz sentido o botão "Tirar foto" (no PC o `capture` é
// ignorado e abriria o mesmo seletor de arquivo, confundindo o dono).
const EH_CELULAR = typeof navigator !== 'undefined' &&
  (/Android|iPhone|iPad|iPod/i.test(navigator.userAgent) ||
   (navigator.maxTouchPoints > 1 && /Macintosh/.test(navigator.userAgent)))   // iPad novo se diz Mac

// Foto de câmera de celular vem com 4-8 MB. Encolhe pra no máximo 1200px e
// JPEG 82% antes de subir: a vitrine mostra a foto pequena mesmo, e o upload
// no 4G da loja deixa de demorar/estourar.
// Decodifica o arquivo. `createImageBitmap` é o caminho rápido, mas recusa
// alguns formatos que o celular gera (HEIC do iPhone, por exemplo) — aí a tag
// <img> resolve, porque o próprio aparelho que tirou a foto sabe abrir.
async function decodificarImagem(file) {
  try {
    const bitmap = await createImageBitmap(file)
    return { fonte: bitmap, largura: bitmap.width, altura: bitmap.height, fechar: () => bitmap.close?.() }
  } catch { /* tenta pela tag <img> */ }
  const url = URL.createObjectURL(file)
  try {
    const img = await new Promise((ok, falha) => {
      const el = new Image()
      el.onload = () => ok(el)
      el.onerror = falha
      el.src = url
    })
    return { fonte: img, largura: img.naturalWidth, altura: img.naturalHeight, fechar: () => URL.revokeObjectURL(url) }
  } catch {
    URL.revokeObjectURL(url)
    return null
  }
}

async function comprimirImagem(file, maxLado = 1200, qualidade = 0.82) {
  if (!file.type?.startsWith('image/') && !/\.(hei[cf]|jpe?g|png|webp)$/i.test(file.name || '')) return file
  if (file.type === 'image/gif') return file
  const img = await decodificarImagem(file)
  if (!img || !img.largura) return file   // não deu pra abrir: sobe original, melhor do que travar o cadastro
  try {
    const ehWeb = /^image\/(jpeg|png|webp)$/.test(file.type || '')
    const escala = Math.min(1, maxLado / Math.max(img.largura, img.altura))
    // Já é pequena, leve e o navegador exibe: sobe do jeito que veio.
    if (escala === 1 && file.size < 900 * 1024 && ehWeb) { img.fechar(); return file }
    const canvas = document.createElement('canvas')
    canvas.width = Math.round(img.largura * escala)
    canvas.height = Math.round(img.altura * escala)
    canvas.getContext('2d').drawImage(img.fonte, 0, 0, canvas.width, canvas.height)
    img.fechar()
    const blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', qualidade))
    // HEIC sempre vira JPEG, mesmo se ficar maior: senão a vitrine mostra foto quebrada.
    if (!blob || (blob.size >= file.size && ehWeb)) return file
    return new File([blob], 'foto.jpg', { type: 'image/jpeg' })
  } catch {
    img.fechar()
    return file
  }
}

// Preço do app FWC: escondido enquanto o app não está no ar. O valor continua
// gravado em produtos.preco_app — é só voltar pra true quando o app publicar.
const MOSTRAR_PRECO_APP = false
// `unidades_por_caixa` nao faz conta nenhuma no sistema: nao soma estoque na
// entrada, nao converte venda, nao mexe em preco. Era so um rotulo, e campo que
// nao faz nada so atrapalha quem cadastra (13/10/2026). O valor continua gravado
// no banco - tem loja com 12 e 100 salvos. Quando a ENTRADA POR CAIXA existir de
// verdade, volta pra true e o campo reaparece no cadastro e na tabela.
const MOSTRAR_UN_CAIXA = false

// CAMPO DE DINHEIRO.
//
// O campo de preço era `type="number"` nascendo com 0 dentro: quem digitava 7
// via "01", "07" — o zero não saía da frente e o valor parecia errado (Branka,
// 25/09). Aqui o campo começa VAZIO e só mostra número quando tem preço.
//
// Digita como se fala: 7 vira 7,00 e 7,5 vira 7,50 quando o dedo sai do campo.
// Vírgula e ponto valem os dois, porque no teclado do celular quem manda é o
// hábito de cada um.
function CampoDinheiro({ name, value, onChange, placeholder = '0,00', style }) {
  const paraTexto = (v) => (Number(v) > 0 ? Number(v).toFixed(2).replace('.', ',') : '')
  const [texto, setTexto] = useState(() => paraTexto(value))
  const [digitando, setDigitando] = useState(false)

  // Valor trocado de fora (abriu outro produto, limpou o formulário): o campo
  // acompanha — menos enquanto a pessoa está digitando nele.
  useEffect(() => { if (!digitando) setTexto(paraTexto(value)) }, [value, digitando])

  const numero = (t) => {
    const limpo = String(t).replace(',', '.').replace(/[^0-9.]/g, '')
    const n = Number(limpo)
    return Number.isFinite(n) ? n : 0
  }
  return (
    <input
      type="text"
      inputMode="decimal"
      name={name}
      value={texto}
      placeholder={placeholder}
      style={style}
      onFocus={e => { setDigitando(true); e.target.select() }}
      onChange={e => {
        // Deixa digitar livre (inclusive "7," no meio do caminho); quem arruma
        // é o onBlur. Travar aqui faria a vírgula sumir enquanto ela escreve.
        const t = e.target.value.replace(/[^0-9.,]/g, '')
        setTexto(t)
        onChange({ target: { name, value: t.trim() === '' ? 0 : numero(t), type: 'text' } })
      }}
      onBlur={e => {
        setDigitando(false)
        const n = numero(e.target.value)
        setTexto(paraTexto(n))
        onChange({ target: { name, value: n, type: 'text' } })
      }}
    />
  )
}

const emptyForm = {
  nome: '',
  categoria: '',
  embalagem: 'caixa',
  unidades_por_caixa: 1,
  controla_casco: false,
  controla_estoque: true,
  preco_custo: 0,
  custo_modo: 'fixo',      // 'fixo' = R$ por unidade | 'pct' = % do valor vendido
  custo_pct_venda: '',
  codigo_barras: '',
  preco_venda: 0,
  vendido_por_peso: false,
  preco_promocional: '',
  destaque: false,
  preco_app: 0,
  faixas_preco: [],
  estoque_minimo: 0,
  ativo: true,
  // Onde o produto vende (mig 0384). Tudo ligado por padrão.
  vende_salao: true,
  vende_mesa: true,
  vende_online: true,
  vende_app: true,
  foto_url: '',
  descricao: '',
}

// Os canais, na ordem da tela. `texto` explica em que telas o produto aparece.
const CANAIS_VENDA = [
  { campo: 'vende_salao',  nome: 'Salão e balcão',  texto: 'garçom, balcão e PDV (a equipe lança)' },
  { campo: 'vende_mesa',   nome: 'QR da mesa',      texto: 'o cliente pede pelo celular na mesa' },
  { campo: 'vende_online', nome: 'Loja Online',     texto: 'cardápio da loja e robô do WhatsApp' },
  { campo: 'vende_app',    nome: 'App do cliente',  texto: 'app da Play Store / iPhone' },
]

const CATALOGO_BASE = 'https://lojaonline.fwcinter.com'

// Campo de categoria com busca (dropdown próprio, estilizado — no lugar do <datalist> feio do navegador).
// `onCriar` cria a categoria na hora, sem sair do cadastro do produto: antes o
// lojista tinha que fechar o produto (perdendo o que já tinha digitado), ir em
// Categorias, criar, e começar tudo de novo.
function CategoriaCombobox({ categorias, value, onChange, onCriar }) {
  const [open, setOpen] = useState(false)
  const [text, setText] = useState(value || '')
  const [criando, setCriando] = useState(false)
  const [erro, setErro] = useState(null)
  const wrapRef = useRef(null)

  // Sincroniza o texto quando o valor muda de fora (abrir modal, editar produto, resetar form).
  useEffect(() => { setText(value || '') }, [value])

  useEffect(() => {
    function onDoc(e) {
      if (wrapRef.current && !wrapRef.current.contains(e.target)) setOpen(false)
    }
    document.addEventListener('mousedown', onDoc)
    return () => document.removeEventListener('mousedown', onDoc)
  }, [])

  const q = norm(text)
  const exata = categorias.some((c) => norm(c.nome) === q)
  // Filtra enquanto digita; se o texto bate exatamente numa categoria, mostra todas (pra poder trocar).
  const filtradas = (q && !exata) ? categorias.filter((c) => norm(c.nome).includes(q)) : categorias
  const podeCriar = Boolean(onCriar) && text.trim().length > 0 && !exata

  function escolher(nome) {
    setText(nome)
    onChange({ target: { name: 'categoria', value: nome } })
    setOpen(false)
  }

  function digitar(e) {
    setText(e.target.value)
    onChange(e)              // mantém form.categoria em sincronia (texto livre, igual antes)
    setErro(null)
    setOpen(true)
  }

  async function criar() {
    const nome = text.trim()
    if (!nome || criando) return
    setCriando(true)
    setErro(null)
    const r = await onCriar(nome)
    setCriando(false)
    if (r?.error) { setErro(r.error); return }
    escolher(r?.nome ?? nome)
  }

  // Enter no campo com nome novo cria a categoria (e não envia o formulário do produto).
  function teclar(e) {
    if (e.key !== 'Enter') return
    if (podeCriar) { e.preventDefault(); criar() }
  }


  return (
    <div ref={wrapRef} style={{ position: 'relative' }}>
      <input
        type="text"
        name="categoria"
        value={text}
        required
        autoComplete="off"
        placeholder={onCriar ? 'Digite pra buscar ou criar...' : 'Digite pra buscar ou escolha...'}
        onChange={digitar}
        onKeyDown={teclar}
        onFocus={(e) => { e.target.select(); setOpen(true) }}
        style={{ paddingRight: 30 }}
      />
      <span style={{ position: 'absolute', right: 10, top: '50%', transform: 'translateY(-50%)', pointerEvents: 'none', color: 'var(--text-muted)', fontSize: 11 }}>▼</span>
      {open && (
        <div style={{
          position: 'absolute', top: 'calc(100% + 4px)', left: 0, right: 0, zIndex: 50,
          maxHeight: 240, overflowY: 'auto',
          background: 'var(--card-bg, var(--bg))', border: '1px solid var(--border)',
          borderRadius: 8, boxShadow: '0 10px 28px rgba(0,0,0,.22)', padding: 4,
        }}>
          {podeCriar && (
            <button
              type="button"
              onClick={criar}
              disabled={criando}
              style={{
                display: 'block', width: '100%', textAlign: 'left',
                padding: '10px', border: 'none', borderRadius: 6, cursor: 'pointer',
                background: 'var(--primary-ring, transparent)', color: 'var(--text)',
                fontSize: 14.5, fontWeight: 700, marginBottom: filtradas.length ? 4 : 0,
              }}
            >
              {criando ? 'Criando...' : <>➕ Criar categoria “{text.trim()}”</>}
            </button>
          )}
          {erro && (
            <div style={{ padding: '6px 10px', color: 'var(--danger, #d33)', fontSize: 13 }}>{erro}</div>
          )}
          {filtradas.length === 0 ? (
            !podeCriar && <div style={{ padding: '9px 10px', color: 'var(--text-muted)', fontSize: 14 }}>Nenhuma categoria encontrada.</div>
          ) : filtradas.map((c) => {
            const sel = c.nome === value
            return (
              <button
                key={c.id}
                type="button"
                onClick={() => escolher(c.nome)}
                style={{
                  display: 'block', width: '100%', textAlign: 'left',
                  padding: '9px 10px', border: 'none', borderRadius: 6, cursor: 'pointer',
                  background: sel ? 'var(--primary-ring)' : 'transparent',
                  color: 'var(--text)', fontSize: 14.5, fontWeight: sel ? 700 : 500,
                }}
                onMouseEnter={(e) => { if (!sel) e.currentTarget.style.background = 'color-mix(in srgb, var(--bg), var(--border) 60%)' }}
                onMouseLeave={(e) => { if (!sel) e.currentTarget.style.background = 'transparent' }}
              >
                {c.nome}
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}

export default function Produtos() {
  const { profile, empresa } = useAuth()
  const navigate = useNavigate()
  const [confirmar, avisoConfirmar] = useConfirmar()
  const [copiadoLink, setCopiadoLink] = useState(false)

  const slug = empresa?.slug ?? null
  const linkCardapio = slug ? `${CATALOGO_BASE}/${slug}` : null
  // Loja que desligou o estoque (botão em Estoque) não precisa ver "Estoque
  // mín. 0" em 99 produtos, nem embalagem/un. por caixa — tudo isso é de
  // distribuidora. Casco idem: só aparece pra quem marcou em algum produto.
  const usaEstoque = empresa?.estoque_ativo ?? true

  function copiarLink() {
    if (!linkCardapio) return
    navigator.clipboard.writeText(linkCardapio)
    setCopiadoLink(true)
    setTimeout(() => setCopiadoLink(false), 2000)
  }
  const fileInputRef = useRef(null)
  const camInputRef = useRef(null)     // input separado com `capture` — abre a câmera direto no celular
  // Trocar/pôr foto clicando na própria foto da lista, sem abrir o cadastro.
  // Foto é o que faz o item vender na vitrine, e passar pelo lápis + rolar o
  // formulário inteiro pra isso fazia o lojista deixar pra depois (e nunca).
  const listaFileRef = useRef(null)
  const listaCamRef = useRef(null)
  const alvoFotoRef = useRef(null)     // id do produto que vai receber a foto
  // Renumeração da ordem das categorias só pode acontecer uma vez por sessão
  // (se o update falhar, não pode ficar tentando em loop).
  const renumerouRef = useRef(false)
  const criouOrfasRef = useRef(false)

  const [produtos, setProdutos] = useState([])
  // Produto com o menuzinho de foto aberto (só no celular, onde galeria e
  // câmera precisam de inputs diferentes) e o que está com upload em andamento.
  const [fotoMenu, setFotoMenu] = useState(null)
  const [subindoFoto, setSubindoFoto] = useState(null)
  const [categorias, setCategorias] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const [search, setSearch] = useState('')
  const [categoriaFiltro, setCategoriaFiltro] = useState('')
  // Arquivados: item que já foi vendido não pode ser apagado (o histórico da venda
  // depende dele), então ele sai da lista por aqui. O ref evita recriar o
  // loadProdutos e disparar o useEffect de carga inicial a cada clique.
  const [page, setPage] = useState(0)
  const [total, setTotal] = useState(0)
  const debounceRef = useRef(null)
  const [showModal, setShowModal] = useState(false)
  const [editingId, setEditingId] = useState(null)
  const [form, setForm] = useState(emptyForm)
  const [saving, setSaving] = useState(false)
  const [uploadingFoto, setUploadingFoto] = useState(false)
  // Prévia local (blob do próprio aparelho): a foto aparece no formulário na hora
  // em que a câmera fecha, sem esperar o 4G subir o arquivo.
  const [fotoPreview, setFotoPreview] = useState('')
  const [duplicandoId, setDuplicandoId] = useState(null)        // produto sendo duplicado (spinner no botão)

  // Quantidade em estoque direto no cadastro do produto. Antes só dava pra
  // lançar na tela Estoque: cadastrava o item e tinha que ir lá só pra dizer
  // quantos tem. Aqui o dono já digita a contagem e a gente grava a
  // movimentação (entrada na criação, ajuste na edição) depois de salvar.
  const [estoqueQtd, setEstoqueQtd] = useState('')          // o que o dono digitou (vazio = não mexer)
  const [saldoLista, setSaldoLista] = useState(() => new Map())  // estoque atual por produto, pra coluna da lista
  const [estoqueSaldo, setEstoqueSaldo] = useState(0)     // saldo atual do produto (0 em produto novo)
  const [carregandoSaldo, setCarregandoSaldo] = useState(false)

  // Complementos / opções do produto (ex.: monte sua quentinha)
  const [grupos, setGrupos] = useState([])
  // Novo modelo: o produto só ESCOLHE categorias já criadas (as opções vivem na
  // tela "Complementos"). Aqui guardamos os vínculos deste produto + o catálogo
  // de categorias da empresa pro seletor.
  const [vinculos, setVinculos] = useState([])         // [{linkId, grupo_id, nome, max_grupo, max_override}]
  const [vincOriginais, setVincOriginais] = useState([]) // snapshot pra saber o que mudou no salvar
  const [catsEmpresa, setCatsEmpresa] = useState([])   // [{id, nome, max}]

  // Rascunho automático: guarda o produto que está sendo editado. Se sair da
  // página / o app recarregar, ao voltar reabre com tudo preenchido (não perde
  // o trabalho). Limpa ao salvar ou cancelar.
  const draftKey = empresa?.id ? `produtos-draft-${empresa.id}` : null
  const limparRascunho = () => { try { if (draftKey) localStorage.removeItem(draftKey) } catch { /* ok */ } }
  const fecharModal = () => { limparRascunho(); trocarPreview(''); setShowModal(false) }
  // Troca a prévia soltando a anterior da memória (blob não some sozinho).
  const trocarPreview = (nova) => setFotoPreview(prev => { if (prev) URL.revokeObjectURL(prev); return nova })
  // Cinto de segurança da foto: escreve a URL direto no rascunho. Se o Android
  // descarregar a página enquanto a câmera estava aberta, esta tela morre no
  // meio do upload — e é o rascunho que reabre o cadastro. Sem isto, ele voltava
  // sem a foto e o dono salvava o produto pelado.
  const gravarFotoNoRascunho = (url) => {
    if (!draftKey) return
    try {
      const d = JSON.parse(localStorage.getItem(draftKey) || 'null')
      if (d?.form) localStorage.setItem(draftKey, JSON.stringify({ ...d, form: { ...d.form, foto_url: url } }))
    } catch { /* quota */ }
  }
  useEffect(() => {
    if (!showModal || !draftKey) return
    try { localStorage.setItem(draftKey, JSON.stringify({ editingId, form, vinculos })) } catch { /* quota */ }
  }, [showModal, editingId, form, vinculos, draftKey])
  const rascunhoRestaurado = useRef(false)
  useEffect(() => {
    if (rascunhoRestaurado.current || !draftKey) return
    rascunhoRestaurado.current = true
    try {
      const d = JSON.parse(localStorage.getItem(draftKey) || 'null')
      if (d && d.form) {
        setEditingId(d.editingId ?? null)
        setForm(d.form)
        setVinculos(Array.isArray(d.vinculos) ? d.vinculos : [])
        setEstoqueQtd(''); setEstoqueSaldo(0)
        if (d.editingId) loadSaldoProduto(d.editingId)
        loadCategoriasEmpresa()
        setShowModal(true)
      }
    } catch { /* rascunho inválido */ }
  }, [draftKey])

  // Complementos na LISTA (accordion pausável estilo iFood, direto na tabela)
  const [compProd, setCompProd] = useState({})            // produtoId -> [grupos]
  const [compAberto, setCompAberto] = useState(() => new Set())
  const [pausandoComp, setPausandoComp] = useState(null)

  function toggleAbrirComp(produtoId) {
    setCompAberto(prev => {
      const n = new Set(prev)
      n.has(produtoId) ? n.delete(produtoId) : n.add(produtoId)
      return n
    })
  }
  // Grupos dentro de cada quentinha vêm recolhidos; clicar no cabeçalho abre as opções.
  const [gruposListaAbertos, setGruposListaAbertos] = useState(() => new Set())
  function toggleAbrirGrupo(produtoId, grupoId) {
    const k = `${produtoId}:${grupoId}`
    setGruposListaAbertos(prev => {
      const n = new Set(prev)
      n.has(k) ? n.delete(k) : n.add(k)
      return n
    })
  }
  // Sobe/desce o grupo (ex.: jogar "Proteínas" pro fim). Renumera tudo 1..n pra não
  // sobrar empate de ordem, e grava só o que mudou.
  async function moverGrupoLista(produtoId, grupoId, delta) {
    const lista = compProd[produtoId] ?? []
    const i = lista.findIndex(g => g.id === grupoId)
    const j = i + delta
    if (i < 0 || j < 0 || j >= lista.length) return
    const nova = [...lista]
    ;[nova[i], nova[j]] = [nova[j], nova[i]]
    const renum = nova.map((g, k) => ({ ...g, ordem: k + 1 }))
    setCompProd(prev => ({ ...prev, [produtoId]: renum }))
    const res = await Promise.all(renum
      .filter((g, k) => g.ordem !== lista.find(x => x.id === g.id)?.ordem)
      .map(g => supabase.from('produto_complemento_grupos')
        .update({ ordem: g.ordem }).eq('produto_id', produtoId).eq('grupo_id', g.id)))
    if (res.some(r => r.error)) {
      setCompProd(prev => ({ ...prev, [produtoId]: lista }))
      alert('Não consegui salvar a nova ordem. Tente de novo.')
    }
  }
  async function togglePausarGrupoLista(produtoId, grupo) {
    const novo = grupo.disponivel === false
    setPausandoComp(grupo.id)
    const patch = (val) => setCompProd(prev => ({
      ...prev, [produtoId]: (prev[produtoId] ?? []).map(g => g.id === grupo.id ? { ...g, disponivel: val } : g),
    }))
    patch(novo)
    const { error } = await supabase.from('complemento_grupos').update({ disponivel: novo }).eq('id', grupo.id)
    setPausandoComp(null)
    if (error) patch(grupo.disponivel)
  }
  async function togglePausarOpcaoLista(produtoId, grupoId, op) {
    const novo = op.disponivel === false
    setPausandoComp(op.id)
    const patch = (val) => setCompProd(prev => ({
      ...prev, [produtoId]: (prev[produtoId] ?? []).map(g => g.id !== grupoId ? g : {
        ...g, opcoes: g.opcoes.map(o => o.id === op.id ? { ...o, disponivel: val } : o),
      }),
    }))
    patch(novo)
    const { error } = await supabase.from('complemento_opcoes').update({ disponivel: novo }).eq('id', op.id)
    setPausandoComp(null)
    if (error) patch(op.disponivel)
  }

  // Catálogo de categorias da empresa (pro seletor "adicionar categoria")
  async function loadCategoriasEmpresa() {
    const { data } = await supabase
      .from('complemento_grupos')
      .select('id, nome, max')
      .eq('empresa_id', profile.empresa_id)
      .order('nome')
    setCatsEmpresa(data ?? [])
  }

  // Vínculos deste produto (quais categorias ele usa + máx. próprio)
  async function loadComplementos(produtoId) {
    const { data } = await supabase
      .from('produto_complemento_grupos')
      .select('id, grupo_id, max_override, ordem, complemento_grupos(nome, max)')
      .eq('produto_id', produtoId)
      .order('ordem')
    const vs = (data ?? []).map(v => ({
      linkId: v.id, grupo_id: v.grupo_id, nome: v.complemento_grupos?.nome ?? '',
      max_grupo: v.complemento_grupos?.max ?? 1, max_override: v.max_override ?? null,
    }))
    setVinculos(vs)
    setVincOriginais(vs)
  }

  function updGrupo(gi, patch) {
    setGrupos(prev => prev.map((g, i) => (i === gi ? { ...g, ...patch } : g)))
  }

  // ── Sabores da categoria DENTRO do modal do produto ─────────────────────
  // Antes daqui só dava pra pendurar a categoria: criar um sabor novo, apagar
  // um ou mexer no preço obrigava a sair e ir na tela Complementos. Agora a
  // categoria abre e edita na hora.
  //
  // Estas edições gravam NA HORA (não esperam o "Salvar" do produto) porque a
  // lista é compartilhada: é a mesma para todos os produtos que usam a categoria.
  const [opcoesPorGrupo, setOpcoesPorGrupo] = useState({}) // grupo_id -> [opções]
  const [usosPorGrupo, setUsosPorGrupo] = useState({})     // grupo_id -> nº de produtos que usam
  const [grupoAberto, setGrupoAberto] = useState(null)     // categoria expandida no modal
  const [opcaoOcupada, setOpcaoOcupada] = useState(null)   // id em gravação ('nova' = criando)
  const [novaOpcao, setNovaOpcao] = useState({ nome: '', preco: '' })

  function setOpcoes(grupoId, fn) {
    setOpcoesPorGrupo(prev => ({ ...prev, [grupoId]: fn(prev[grupoId] ?? []) }))
  }

  async function abrirOpcoes(grupoId) {
    if (grupoAberto === grupoId) { setGrupoAberto(null); return }
    setGrupoAberto(grupoId)
    setNovaOpcao({ nome: '', preco: '' })
    if (opcoesPorGrupo[grupoId]) return
    const [opRes, usoRes] = await Promise.all([
      supabase.from('complemento_opcoes')
        .select('id, nome, preco_adicional, disponivel, ordem')
        .eq('grupo_id', grupoId).order('ordem').order('nome'),
      supabase.from('produto_complemento_grupos')
        .select('produto_id', { count: 'exact', head: true }).eq('grupo_id', grupoId),
    ])
    if (opRes.error) { setError('Não consegui abrir os sabores: ' + opRes.error.message); return }
    setOpcoes(grupoId, () => opRes.data ?? [])
    setUsosPorGrupo(prev => ({ ...prev, [grupoId]: usoRes.count ?? 0 }))
  }

  async function salvarOpcao(grupoId, op, patch) {
    setOpcaoOcupada(op.id)
    setOpcoes(grupoId, arr => arr.map(o => (o.id === op.id ? { ...o, ...patch } : o)))
    const { error: err } = await supabase.from('complemento_opcoes').update(patch).eq('id', op.id)
    setOpcaoOcupada(null)
    if (err) {
      setError('Não consegui salvar: ' + err.message)
      setOpcoes(grupoId, arr => arr.map(o => (o.id === op.id ? op : o)))
    }
  }

  async function adicionarOpcao(grupoId) {
    const nome = novaOpcao.nome.trim()
    if (!nome) return
    const atual = opcoesPorGrupo[grupoId] ?? []
    if (atual.some(o => (o.nome ?? '').trim().toLowerCase() === nome.toLowerCase())) {
      setError(`“${nome}” já está nesta lista.`)
      return
    }
    const preco = Number(String(novaOpcao.preco).replace(',', '.')) || 0
    const ordem = atual.reduce((m, o) => Math.max(m, Number(o.ordem) || 0), 0) + 1
    setOpcaoOcupada('nova')
    setError(null)
    const { data, error: err } = await supabase.from('complemento_opcoes')
      .insert({ grupo_id: grupoId, nome, preco_adicional: preco, ordem, disponivel: true })
      .select('id, nome, preco_adicional, disponivel, ordem')
      .single()
    setOpcaoOcupada(null)
    if (err) { setError('Não consegui criar o sabor: ' + err.message); return }
    setOpcoes(grupoId, arr => [...arr, data])
    setNovaOpcao({ nome: '', preco: '' })
  }

  async function apagarOpcao(grupoId, op) {
    const usos = usosPorGrupo[grupoId] ?? 1
    const ok = await confirmar({
      titulo: `Apagar “${op.nome}” da lista?`,
      texto: 'Ele some da lista de escolha do cliente — não dá pra desfazer.',
      aviso: usos > 1
        ? `Esta lista é usada em ${usos} produtos, então ele some de todos eles.`
        : 'Se é só porque acabou, use o Pausar ao lado — aí volta com um clique.',
      textoOk: 'Sim, apagar',
    })
    if (!ok) return
    setOpcaoOcupada(op.id)
    const { error: err } = await supabase.from('complemento_opcoes').delete().eq('id', op.id)
    setOpcaoOcupada(null)
    if (err) { setError('Não consegui apagar: ' + err.message); return }
    setOpcoes(grupoId, arr => arr.filter(o => o.id !== op.id))
  }

  // Sobe/desce um grupo de complemento na ordem que aparece pro cliente.
  // A ordem é salva (campo `ordem`) quando o produto é salvo.
  function moverVinculo(i, dir) {
    setVinculos(prev => {
      const j = i + dir
      if (j < 0 || j >= prev.length) return prev
      const arr = [...prev]
      ;[arr[i], arr[j]] = [arr[j], arr[i]]
      return arr
    })
  }
  function updOpcao(gi, oi, patch) {
    setGrupos(prev => prev.map((g, i) =>
      i === gi ? { ...g, opcoes: g.opcoes.map((o, j) => (j === oi ? { ...o, ...patch } : o)) } : g))
  }

  // Categorias é uma página inteira (/produtos?categorias=1), não um pop-up: assim
  // o botão voltar do navegador fecha ela e dá pra abrir direto pelo link.
  const [searchParams, setSearchParams] = useSearchParams()
  const showCategModal = searchParams.has('categorias')
  const [buscaCat, setBuscaCat] = useState('') // filtro da página de Categorias
  const setShowCategModal = (abrir) => setSearchParams(abrir ? { categorias: '1' } : {})
  // Exclusão de categoria que ainda tem produtos: { id, nome, qtd, destino }
  const [catExcluir, setCatExcluir] = useState(null)
  const [excluindoCat, setExcluindoCat] = useState(false)
  const [dragIdx, setDragIdx] = useState(null)
  const [novaCategoria, setNovaCategoria] = useState('')
  const [savingCateg, setSavingCateg] = useState(false)
  const [categError, setCategError] = useState(null)
  const [duplicandoCatId, setDuplicandoCatId] = useState(null)  // categoria sendo duplicada
  const [pausaCat, setPausaCat] = useState({})                   // nome -> { total, pausados }
  const [pausandoCatId, setPausandoCatId] = useState(null)
  const [editandoCatId, setEditandoCatId] = useState(null)      // categoria em edição de nome
  const [editandoCatNome, setEditandoCatNome] = useState('')
  const [salvandoRenome, setSalvandoRenome] = useState(false)

  const [embalagens, setEmbalagens] = useState([])
  const [showEmbalagensModal, setShowEmbalagensModal] = useState(false)
  const [novaEmbalagem, setNovaEmbalagem] = useState('')
  const [savingEmb, setSavingEmb] = useState(false)
  const [embError, setEmbError] = useState(null)

  // Categoria que só existe ESCRITA no produto (veio de importação de cardápio,
  // ou o nome foi trocado depois) não tinha linha aqui — e por isso não aparecia
  // na lista pra loja marcar o setor. Ela caía calada no padrão "salão" e o
  // pedido não saía na impressora da cozinha: foi o que segurou 27 comandas de
  // espetinho da Saidera numa noite só, com a loja achando que a impressora
  // estava com defeito (o papel de teste saía, os produtos não).
  //
  // Aqui a linha que falta é criada, SEM mexer no setor de nada: ela nasce no
  // padrão de sempre, só passa a existir pra poder ser configurada.
  async function criarCategoriasOrfas(lista) {
    if (!profile?.empresa_id || criouOrfasRef.current) return false
    const chave = v => String(v ?? '').trim().toLowerCase()
    const { data: prods, error: errProds } = await fetchAll(() => supabase.from('produtos')
      .select('categoria').eq('empresa_id', profile.empresa_id)
      .is('arquivado_em', null).order('id'))
    if (errProds) return false
    const existentes = new Set(lista.map(c => chave(c.nome)))
    const vistas = new Set()
    const faltando = []
    for (const pr of (prods ?? [])) {
      const nome = String(pr.categoria ?? '').trim()
      const k = chave(nome)
      if (!nome || existentes.has(k) || vistas.has(k)) continue
      vistas.add(k)
      faltando.push(nome)
    }
    if (!faltando.length) return false
    criouOrfasRef.current = true
    let ordem = Math.max(0, ...lista.map(c => Number(c.ordem) || 0))
    const { error } = await supabase.from('categorias').insert(
      faltando.map(nome => ({ empresa_id: profile.empresa_id, nome, ordem: ++ordem })),
    )
    return !error
  }

  // PAUSAR A CATEGORIA INTEIRA (26/10): nao existe flag na categoria — pausa e
  // reativa os PRODUTOS dela com o mesmo estado unico do togglePausar (ativo +
  // disponivel_delivery), entao vale em todos os canais e espelha no iFood
  // pelos gatilhos de sempre. Categoria "pausada" = todos os itens pausados.
  async function carregarPausaCategorias() {
    const { data } = await supabase.from('produtos').select('categoria, ativo, disponivel_delivery')
      .eq('empresa_id', profile.empresa_id).is('arquivado_em', null).limit(5000)
    const m = {}
    for (const p of data ?? []) {
      const r = m[p.categoria] ??= { total: 0, pausados: 0 }
      r.total++
      if (p.ativo === false || p.disponivel_delivery === false) r.pausados++
    }
    setPausaCat(m)
  }

  async function handlePausarCategoria(c) {
    const r = pausaCat[c.nome] ?? { total: 0, pausados: 0 }
    if (!r.total) { setCategError('Esta categoria não tem produtos.'); return }
    const reativar = r.pausados === r.total
    const ok = await confirmar({
      titulo: reativar ? `Reativar a categoria “${c.nome}”?` : `Pausar a categoria “${c.nome}”?`,
      texto: reativar
        ? `Volta a vender os ${r.total} produto${r.total === 1 ? '' : 's'} dela.`
        : `Pausa os ${r.total} produto${r.total === 1 ? '' : 's'} dela de uma vez (balcão, mesa, app, Loja Online e iFood). Dá pra reativar com um clique.`,
      textoOk: reativar ? 'Reativar' : 'Pausar',
      perigo: false,
      icone: reativar ? '▶' : '⏸',
    })
    if (!ok) return
    setPausandoCatId(c.id); setCategError(null)
    let q = supabase.from('produtos').update({ ativo: reativar, disponivel_delivery: reativar })
      .eq('empresa_id', profile.empresa_id).eq('categoria', c.nome).is('arquivado_em', null)
    // Item sem estoque continua pausado pelo proprio estoque.
    if (reativar) q = q.not('pausado_por_estoque', 'is', true)
    const { error } = await q
    setPausandoCatId(null)
    if (error) { setCategError('Não consegui pausar: ' + error.message); return }
    await carregarPausaCategorias()
    await loadProdutos(search, categoriaFiltro)
  }

  async function loadCategorias() {
    const { data } = await supabase
      .from('categorias')
      .select('id, nome, ordem, hora_inicio, hora_fim, setor, isento_taxa, dias_semana, oculta_online, faixas_preco, sob_encomenda')
      // A mig 0341 abriu a leitura de categorias pra qualquer logado; sem este filtro a
      // tela listava (e renumerava junto) as categorias de todas as lojas.
      .eq('empresa_id', profile.empresa_id)
      .order('ordem', { ascending: true })
      .order('nome', { ascending: true })
    const lista = data ?? []
    setCategorias(lista)
    carregarPausaCategorias()
    if (await criarCategoriasOrfas(lista)) { await loadCategorias(); return }
    // Conserta lista antiga com ordem 0 ou empatada (categoria criada antes do
    // fix). Renumera 1..n mantendo a ordem que já está aparecendo na tela.
    const ordens = lista.map(c => c.ordem ?? 0)
    const empatadaOuZerada = ordens.some(o => o < 1) || new Set(ordens).size !== ordens.length
    if (lista.length && empatadaOuZerada && !renumerouRef.current) {
      renumerouRef.current = true
      await persistOrdem(lista)
    }
    return lista
  }

  // Salva o horário de disponibilidade da categoria (hora_inicio/hora_fim).
  // Vazio => null (sempre disponível). Otimista + persiste.
  async function salvarHorarioCategoria(id, campo, valor) {
    const v = valor ? valor : null
    setCategorias(cs => cs.map(c => (c.id === id ? { ...c, [campo]: v } : c)))
    await supabase.from('categorias').update({ [campo]: v }).eq('id', id)
  }

  // Dias em que a categoria aparece (mig 0220). Nasceu da "Quarta do Picolé" da
  // CD Bom: promoção que vale só na quarta, e nos outros dias alguém tinha que
  // lembrar de pausar item por item — e de despausar na quarta seguinte.
  // Nenhum dia marcado = todo dia, que é como as categorias sempre foram.
  async function alternarDiaCategoria(id, dia) {
    const atual = categorias.find(c => c.id === id)?.dias_semana ?? []
    const novo = atual.includes(dia) ? atual.filter(d => d !== dia) : [...atual, dia].sort((a, b) => a - b)
    const valor = novo.length === 0 || novo.length === 7 ? null : novo
    setCategorias(cs => cs.map(c => (c.id === id ? { ...c, dias_semana: valor } : c)))
    await supabase.from('categorias').update({ dias_semana: valor }).eq('id', id)
  }

  // Marca a categoria como COZINHA ou SALÃO (mig 0184). Quem lê isso é a
  // impressão da comanda de mesa: a térmica da cozinha só imprime os itens de
  // categoria 'cozinha', a da frente imprime o resto. A regra é salão sai tudo
  // menos o que é da cozinha, por isso o padrão é salão.
  async function salvarSetorCategoria(id, setor) {
    setCategorias(cs => cs.map(c => (c.id === id ? { ...c, setor } : c)))
    await supabase.from('categorias').update({ setor }).eq('id', id)
  }

  // Tira (ou devolve) a categoria da base da taxa de serviço (mig 0192). O item
  // continua na conta e no faturamento; só não entra na conta dos 10%. Nasceu do
  // couvert artístico: é o cachê do músico, não serviço de mesa.
  async function salvarIsentoTaxa(id, isento) {
    setCategorias(cs => cs.map(c => (c.id === id ? { ...c, isento_taxa: isento } : c)))
    await supabase.from('categorias').update({ isento_taxa: isento }).eq('id', id)
  }

  // Categoria vendida sob encomenda (mig 0452): o cliente escolhe o DIA e o
  // pedido conta no limite do dia. Só aparece em loja com a chave ligada.
  async function salvarSobEncomenda(id, valor) {
    setCategorias(cs => cs.map(c => (c.id === id ? { ...c, sob_encomenda: valor } : c)))
    await supabase.from('categorias').update({ sob_encomenda: valor }).eq('id', id)
  }

  // Preço por quantidade da CATEGORIA (mig 0329): "a partir de 3, R$ 3,33". Conta
  // a soma de tudo que o cliente leva da categoria (misturando os sabores) e vale
  // no lugar da faixa de cada produto. Qtd ou preço vazios = sem faixa.
  async function salvarFaixaCategoria(id, qtdTxt, precoTxt) {
    const qtd = parseInt(String(qtdTxt).replace(/\D/g, ''), 10) || 0
    const preco = parseFloat(String(precoTxt).replace(',', '.')) || 0
    const faixas = qtd > 1 && preco > 0 ? [{ qtd_min: qtd, preco: Math.round(preco * 100) / 100 }] : []
    setCategorias(cs => cs.map(c => (c.id === id ? { ...c, faixas_preco: faixas } : c)))
    await supabase.from('categorias').update({ faixas_preco: faixas }).eq('id', id)
  }

  // Persiste a ordem 1..n de uma nova lista de categorias (otimista)
  async function persistOrdem(novaLista) {
    setCategorias(novaLista.map((c, i) => ({ ...c, ordem: i + 1 })))
    await Promise.all(novaLista.map((c, i) =>
      supabase.from('categorias').update({ ordem: i + 1 }).eq('id', c.id)))
    loadCategorias()
  }

  // Setas (reserva / celular)
  function moverCategoria(index, dir) {
    const outro = index + dir
    if (outro < 0 || outro >= categorias.length) return
    const arr = [...categorias]
    ;[arr[index], arr[outro]] = [arr[outro], arr[index]]
    persistOrdem(arr)
  }

  // Arrastar e soltar
  function onSoltarCategoria(dropIdx) {
    const from = dragIdx
    setDragIdx(null)
    if (from == null || from === dropIdx) return
    const arr = [...categorias]
    const [movida] = arr.splice(from, 1)
    arr.splice(dropIdx, 0, movida)
    persistOrdem(arr)
  }

  async function loadEmbalagens() {
    const { data } = await supabase
      .from('embalagens')
      .select('id, nome')
      .order('nome', { ascending: true })
    setEmbalagens(data ?? [])
  }

  const loadProdutos = useCallback(async (busca = '', categ = '') => {
    setLoading(true)
    setError(null)
    // Carrega tudo (até 1000) e a paginação é feita no cliente, seguindo a ORDEM
    // das categorias (Quentinhas, Janta, Lanches, Tapioca...). Assim a busca do
    // banco (alfabética) não separa mais uma categoria entre páginas diferentes.
    const termo = busca.trim()
    const nt = norm(termo)
    // Busca por COMPLEMENTO ignorando acento: filtra o conjunto (pequeno) de
    // categorias/opções da empresa no cliente e mapeia pros produtos via a ponte.
    let idsPorComp = []
    if (nt) {
      const { data: cats } = await supabase
        .from('complemento_grupos')
        .select('id, nome, complemento_opcoes(nome)')
        .eq('empresa_id', profile.empresa_id)
      const gruposMatch = (cats ?? [])
        .filter(g => norm(g.nome).includes(nt) || (g.complemento_opcoes ?? []).some(o => norm(o.nome).includes(nt)))
        .map(g => g.id)
      if (gruposMatch.length) {
        const { data: vinc } = await supabase
          .from('produto_complemento_grupos')
          .select('produto_id')
          .in('grupo_id', gruposMatch)
        idsPorComp = [...new Set((vinc ?? []).map(v => v.produto_id).filter(Boolean))]
      }
    }
    // Carrega os produtos (categoria filtra no banco) e o termo filtra no cliente
    // (nome sem acento OU casou por complemento).
    // fetchAll pagina: loja de deposito passa de 4 mil produtos e o corte em 1000
    // fazia o dono achar que a planilha nao tinha subido inteira.
    const montaQuery = () => {
      let q = supabase
        .from('produtos')
        .select('*')
        .order('nome', { ascending: true })
        .order('id')
      if (categ) q = q.eq('categoria', categ)
      return q
    }
    let { data, error } = await fetchAll(montaQuery)
    if (!error && nt) {
      const idset = new Set(idsPorComp)
      data = (data ?? []).filter(p => norm(p.nome).includes(nt) || idset.has(p.id))
    }
    const count = (data ?? []).length
    if (error) setError(error.message)
    else {
      setProdutos(data ?? [])
      setTotal(count ?? 0)
      // Estoque atual de cada produto (mesma view da tela Estoque)
      if (usaEstoque && profile?.empresa_id) {
        const { data: sd } = await fetchAll(() => supabase
          .from('estoque_saldo').select('produto_id, quantidade_atual')
          .eq('empresa_id', profile.empresa_id).order('produto_id'))
        setSaldoLista(new Map((sd ?? []).map(s => [s.produto_id, Number(s.quantidade_atual ?? 0)])))
      }
      // Complementos dos produtos exibidos (accordion pausável na própria lista)
      const ids = (data ?? []).map(p => p.id)
      if (ids.length) {
        const { data: gs } = await supabase
          .from('produto_complemento_grupos')
          .select('produto_id, ordem, min_override, max_override, complemento_grupos(id, nome, min, max, disponivel, complemento_opcoes(id, nome, preco_adicional, disponivel, ordem))')
          .in('produto_id', ids)
          .order('ordem')
        const map = {}
        for (const v of (gs ?? [])) {
          const g = v.complemento_grupos
          if (!g) continue
          const opcoes = (g.complemento_opcoes ?? []).sort((a, b) => (a.ordem ?? 0) - (b.ordem ?? 0))
          ;(map[v.produto_id] ??= []).push({
            id: g.id, nome: g.nome, min: v.min_override ?? g.min ?? 0, max: v.max_override ?? g.max ?? 1, ordem: v.ordem ?? 0,
            disponivel: g.disponivel !== false, opcoes,
          })
        }
        for (const pid in map) map[pid].sort((a, b) => (a.ordem ?? 0) - (b.ordem ?? 0))
        setCompProd(map)
        // Achou pelo complemento? abre o accordion desses produtos pra já ver/pausar o complemento.
        if (idsPorComp.length) {
          const shown = new Set(ids)
          setCompAberto(new Set(idsPorComp.filter(id => shown.has(id))))
        }
      } else setCompProd({})
    }
    setLoading(false)
  }, [])

  // PAUSAR É UM ESTADO SÓ (29/09).
  //
  // Eram dois interruptores diferentes: o `ativo` (esta tela) e o
  // `disponivel_delivery` (tela Catálogo). Pausar num não pausava no outro, e o
  // produto sumia da vitrine continuando "ativo" aqui — ninguém achava o porquê.
  // Foi o caso dos baldes de açaí da CDBom: 3 pausados no Catálogo havia dias,
  // ativos nesta tela, fora da loja online. No sistema inteiro havia 40 itens
  // assim, em 6 lojas.
  //
  // Agora os dois botões escrevem nos DOIS campos: pausou aqui, pausou lá.
  // Só pra loja que escolheu "pausar quando zerar" (empresas.pausa_sem_estoque) — a que vende no negativo
  // reativa normal.
  const semEstoquePausado = (p) => !!empresa?.pausa_sem_estoque && !!p.pausado_por_estoque && p.controla_estoque !== false
    && Number(saldoLista.has(p.id) ? saldoLista.get(p.id) : 0) <= 0

  // O aviso já leva pro conserto: a contagem, aberta na aba Revenda e com o produto buscado.
  async function avisarSemEstoque(p) {
    const ir = await confirmar({
      titulo: `“${p.nome}” está sem estoque`,
      texto: 'Ele foi pausado sozinho porque o estoque zerou, e só volta a vender quando tiver estoque. Se tem na prateleira, ajuste a quantidade (ou lance a compra) que ele volta na hora.',
      textoOk: '📋 Ajustar o estoque',
      textoCancelar: 'Agora não',
      perigo: false,
      icone: '📦',
    })
    if (ir) navigate(`/estoque?aba=contar&item=prod&busca=${encodeURIComponent(p.nome)}`)
  }

  async function togglePausar(p) {
    const novo = !p.ativo
    // Pausado porque o estoque zerou: não volta na mão (o banco também recusa, mig 0419). Volta sozinho
    // quando entrar mercadoria — Lançar compra ou Contar estoque.
    if (novo && semEstoquePausado(p)) { avisarSemEstoque(p); return }
    setProdutos(prev => prev.map(x => x.id === p.id ? { ...x, ativo: novo, disponivel_delivery: novo } : x))
    const { error } = await supabase.from('produtos')
      .update({ ativo: novo, disponivel_delivery: novo }).eq('id', p.id)
    if (error) {
      setProdutos(prev => prev.map(x => x.id === p.id ? { ...x, ativo: !novo, disponivel_delivery: !novo } : x))
      setError(error.message)
    }
  }

  // Estrela da Loja Online (mig 0258): põe ou tira o produto da faixa de
  // destaques do topo do cardápio. 1 clique, sem abrir o produto.
  async function toggleDestaque(p) {
    const novo = !p.destaque
    setProdutos(prev => prev.map(x => x.id === p.id ? { ...x, destaque: novo } : x))
    const { error } = await supabase.from('produtos').update({ destaque: novo }).eq('id', p.id)
    if (error) {
      setProdutos(prev => prev.map(x => x.id === p.id ? { ...x, destaque: !novo } : x))
      setError(error.message)
    }
  }

  function handleSearch(val) {
    setSearch(val)
    setPage(0)
    clearTimeout(debounceRef.current)
    debounceRef.current = setTimeout(() => loadProdutos(val, categoriaFiltro), 400)
  }

  function handleCategoria(val) {
    setCategoriaFiltro(val)
    setPage(0)
    loadProdutos(search, val)
  }

  function irParaPagina(pg) {
    // Paginação no cliente: só troca a página, sem recarregar do banco.
    setPage(pg)
  }

  useEffect(() => {
    loadProdutos('', '')
    loadCategorias()
    loadEmbalagens()
  }, [loadProdutos])

  // Cria a categoria e devolve o nome pra quem chamou. Serve tanto pro modal de
  // Categorias quanto pro campo dentro do cadastro do produto.
  async function criarCategoria(nomeBruto) {
    const nome = (nomeBruto ?? '').trim()
    if (!nome) return { error: 'Digite o nome da categoria.' }
    if (!profile?.empresa_id) return { error: 'Empresa não identificada.' }
    // Já existe com outro acento/caixa? Aproveita a que está lá em vez de duplicar.
    const jaTem = categorias.find(c => norm(c.nome) === norm(nome))
    if (jaTem) return { nome: jaTem.nome }
    const { error } = await supabase.rpc('add_categoria', { p_nome: nome })
    if (error) return { error: error.message }
    // A RPC cria a categoria com ordem 0: sem isso ela pularia pro topo do
    // cardápio e empataria com as outras recém-criadas. Entra no fim da fila.
    const lista = await loadCategorias()
    const nova = lista.find(c => c.nome === nome)
    if (nova) await persistOrdem([...lista.filter(c => c.id !== nova.id), nova])
    return { nome }
  }

  async function handleSaveCategoria(e) {
    e.preventDefault()
    if (!novaCategoria.trim()) return
    setSavingCateg(true)
    setCategError(null)
    const r = await criarCategoria(novaCategoria)
    setSavingCateg(false)
    if (r.error) { setCategError(r.error); return }
    setNovaCategoria('')
  }

  function iniciarRenomear(c) {
    setCategError(null)
    setEditandoCatId(c.id)
    setEditandoCatNome(c.nome)
  }
  function cancelarRenomear() {
    setEditandoCatId(null)
    setEditandoCatNome('')
  }
  // Renomeia a categoria e arrasta os produtos junto (RPC atômica no banco).
  async function salvarRenomear(c) {
    const nome = editandoCatNome.trim()
    if (!nome || nome === c.nome) { cancelarRenomear(); return }
    setSalvandoRenome(true)
    setCategError(null)
    const { error } = await supabase.rpc('renomear_categoria', { p_id: c.id, p_nome: nome })
    setSalvandoRenome(false)
    if (error) { setCategError(error.message); return }
    cancelarRenomear()
    await loadCategorias()
    await loadProdutos(search, categoriaFiltro)
    // Se o filtro estava nessa categoria, acompanha o nome novo.
    if (categoriaFiltro === c.nome) setCategoriaFiltro(nome)
  }

  async function handleDeleteCategoria(id, nome) {
    // Categoria com produtos dentro precisa de destino. Sem perguntar, os
    // produtos ficavam com o nome de uma categoria que não existe mais: somem do
    // filtro e da lista de envio pro iFood, e o lojista não tem como saber.
    const { count } = await supabase.from('produtos')
      .select('id', { count: 'exact', head: true })
      .eq('empresa_id', profile.empresa_id).eq('categoria', nome)

    if (count > 0) { setCatExcluir({ id, nome, qtd: count, destino: '' }); return }

    const ok = await confirmar({
      titulo: `Excluir a categoria “${nome}”?`,
      texto: 'A categoria some da lista — não dá pra desfazer.',
      aviso: 'Ela está vazia, então nenhum produto é afetado.',
      textoOk: 'Sim, excluir',
    })
    if (!ok) return
    const { error } = await supabase.from('categorias').delete().eq('id', id)
    if (error) { setCategError(error.message); return }
    loadCategorias()
  }

  // Move os produtos pra outra categoria (ou apaga junto) e só então tira a
  // categoria da lista.
  async function confirmarExclusaoCategoria(apagarProdutos) {
    const { id, nome, destino, qtd } = catExcluir
    if (!apagarProdutos && !destino) { setCategError('Escolha pra onde vão os produtos.'); return }

    if (apagarProdutos) {
      const ok = await confirmar({
        titulo: `Excluir “${nome}” e os ${qtd} produtos dela?`,
        texto: 'Os produtos somem do cardápio de vez, aqui e no iFood se estiverem publicados lá. Não dá pra desfazer.',
        aviso: 'As vendas antigas continuam certinhas — cada venda guarda o nome e o preço do que foi vendido.',
        textoOk: `Sim, excluir a categoria e ${qtd} produto(s)`,
      })
      if (!ok) return
    }

    setExcluindoCat(true); setCategError(null)
    const r = apagarProdutos
      ? await supabase.from('produtos').delete().eq('empresa_id', profile.empresa_id).eq('categoria', nome)
      : await supabase.from('produtos').update({ categoria: destino }).eq('empresa_id', profile.empresa_id).eq('categoria', nome)

    if (r.error) { setExcluindoCat(false); setCategError(r.error.message); return }

    const { error } = await supabase.from('categorias').delete().eq('id', id)
    setExcluindoCat(false)
    if (error) { setCategError(error.message); return }
    setCatExcluir(null)
    await loadCategorias()
    await loadProdutos(search, categoriaFiltro)
  }

  async function handleAddEmbalagem(e) {
    e.preventDefault()
    const nome = novaEmbalagem.trim()
    if (!nome) return
    setSavingEmb(true)
    setEmbError(null)
    const { error } = await supabase.rpc('add_embalagem', { p_nome: nome })
    setSavingEmb(false)
    if (error) { setEmbError(error.message); return }
    setNovaEmbalagem('')
    loadEmbalagens()
  }

  async function handleDeleteEmbalagem(id, nome) {
    const ok = await confirmar({
      titulo: `Excluir a embalagem “${nome}”?`,
      texto: 'Ela some da lista de escolha — não dá pra desfazer.',
      textoOk: 'Sim, excluir',
    })
    if (!ok) return
    const { error } = await supabase.from('embalagens').delete().eq('id', id)
    if (error) { setEmbError(error.message); return }
    loadEmbalagens()
  }

  // Como o formulário estava quando abriu. Serve pra barra de baixo dizer que
  // existe alteração esperando o Salvar — a tela é longa e o botão some do campo
  // de visão enquanto a pessoa rola (Branka, 25/09).
  const formAoAbrir = useRef('')

  function openNew() {
    setEditingId(null)
    setVinculos([]); setVincOriginais([])
    setEstoqueQtd(''); setEstoqueSaldo(0)
    loadCategoriasEmpresa()
    const inicial = { ...emptyForm, categoria: categorias[0]?.nome ?? '' }
    setForm(inicial)
    formAoAbrir.current = JSON.stringify(inicial)
    setShowModal(true)
  }

  function openEdit(produto) {
    setEditingId(produto.id)
    setVinculos([]); setVincOriginais([])
    setEstoqueQtd(''); setEstoqueSaldo(0)
    loadCategoriasEmpresa()
    loadComplementos(produto.id)
    loadSaldoProduto(produto.id)
    const inicial = {
      nome: produto.nome ?? '',
      categoria: produto.categoria ?? categorias[0]?.nome ?? '',
      embalagem: produto.embalagem ?? 'caixa',
      unidades_por_caixa: produto.unidades_por_caixa ?? 1,
      controla_casco: produto.controla_casco ?? false,
      controla_estoque: produto.controla_estoque ?? true,
      preco_custo: produto.preco_custo ?? 0,
      custo_modo: produto.custo_pct_venda != null ? 'pct' : 'fixo',
      custo_pct_venda: produto.custo_pct_venda ?? '',
      codigo_barras: produto.codigo_barras ?? '',
      preco_venda: produto.preco_venda ?? 0,
      vendido_por_peso: !!produto.vendido_por_peso,
      preco_promocional: produto.preco_promocional ?? '',
      destaque: !!produto.destaque,
      preco_app: produto.preco_app ?? 0,
      faixas_preco: produto.faixas_preco ?? [],
      estoque_minimo: produto.estoque_minimo ?? 0,
      qtd_minima: produto.qtd_minima ?? '',
      ativo: produto.ativo ?? true,
      vende_salao: produto.vende_salao ?? true,
      vende_mesa: produto.vende_mesa ?? true,
      vende_online: produto.vende_online ?? true,
      vende_app: produto.vende_app ?? true,
      foto_url: produto.foto_url ?? '',
      descricao: produto.descricao ?? '',
    }
    setForm(inicial)
    formAoAbrir.current = JSON.stringify(inicial)
    trocarPreview('')
    setShowModal(true)
  }

  // Saldo atual do produto (mesma view que a tela Estoque usa) pra mostrar
  // "tem X hoje" e calcular a diferença quando o dono digitar a contagem nova.
  async function loadSaldoProduto(produtoId) {
    if (!usaEstoque || !produtoId) return
    setCarregandoSaldo(true)
    const { data } = await supabase
      .from('estoque_saldo')
      .select('quantidade_atual')
      .eq('produto_id', produtoId)
      .maybeSingle()
    setEstoqueSaldo(Number(data?.quantidade_atual ?? 0))
    setCarregandoSaldo(false)
  }

  // Grava a movimentação do que foi digitado no cadastro. É CONTAGEM, não soma:
  // guardamos só a diferença pro saldo atual (igual o "ajuste" da tela Estoque),
  // senão quem edita o produto de novo dobraria o estoque.
  async function gravarMovimentoEstoque(produtoId, novoEditando) {
    if (!usaEstoque || !form.controla_estoque) return null
    if (estoqueQtd === '' || estoqueQtd == null) return null
    const contado = Number(estoqueQtd)
    if (!Number.isFinite(contado) || contado < 0) return null
    const atual = novoEditando ? estoqueSaldo : 0
    const diferenca = contado - atual
    if (diferenca === 0) return null
    // Estoque inicial do cadastro: o custo digitado ali vale como preço de compra,
    // pro histórico de compras não nascer sem valor.
    const custoCad = Number(String(form.preco_custo ?? '').replace(',', '.'))
    const unit = !novoEditando && Number.isFinite(custoCad) && custoCad > 0 ? custoCad : null
    const { error } = await supabase.from('estoque_movimentos').insert({
      produto_id: produtoId,
      tipo: diferenca > 0 ? 'entrada' : 'saida',
      quantidade: Math.abs(diferenca),
      motivo: novoEditando ? 'ajuste_inventario' : 'compra',
      observacao: novoEditando
        ? `Ajuste pelo cadastro do produto: contado ${contado}`
        : `Estoque inicial no cadastro: ${contado}`,
      custo_unit: unit,
      valor_total: unit ? unit * Math.abs(diferenca) : null,
    })
    return error?.message ?? null
  }

  function handleChange(e) {
    const { name, value, type, checked } = e.target
    setForm((prev) => ({
      ...prev,
      [name]: type === 'checkbox' ? checked : value,
    }))
  }

  // Tela de corte: devolve a foto cortada, o original (GIF) ou null (cancelou).
  const [corte, setCorte] = useState(null)
  function pedirCorte(file) {
    if (file.type === 'image/gif') return Promise.resolve(file)
    return new Promise(resolve => setCorte({ file, resolve }))
  }
  function fecharCorte(resultado) {
    const c = corte
    setCorte(null)
    c?.resolve(resultado)
  }

  async function handleFotoChange(e) {
    const file = e.target.files?.[0]
    // Zera o input logo: sem isso, tirar/escolher a MESMA foto de novo não
    // dispara o onChange e parece que o sistema ignorou.
    e.target.value = ''
    if (!file) return
    if (!profile?.empresa_id) { setError('Empresa não identificada para upload.'); return }

    const cortada = await pedirCorte(file)
    if (!cortada) return
    trocarPreview(URL.createObjectURL(cortada))
    setUploadingFoto(true)
    setError(null)

    try {
      const arquivo = await comprimirImagem(cortada)
      // Nome vindo da câmera/galeria pode ter acento e espaço — o storage recusa.
      const nomeSeguro = (arquivo.name || 'foto.jpg')
        .normalize('NFD').replace(/\p{Diacritic}/gu, '').replace(/[^\w.-]+/g, '_')

      // Internet da loja oscila: tenta duas vezes antes de desistir. Caminho novo
      // a cada tentativa, pra nunca esbarrar em arquivo pela metade.
      let uploadData = null
      let uploadError = null
      for (let tentativa = 0; tentativa < 2; tentativa++) {
        const path = `${profile.empresa_id}/${Date.now()}_${nomeSeguro}`
        const r = await supabase.storage.from('produto-fotos').upload(path, arquivo, { upsert: true })
        uploadData = r.data
        uploadError = r.error
        if (!uploadError) break
      }
      if (uploadError) throw new Error(uploadError.message)

      const { data: urlData } = supabase.storage
        .from('produto-fotos')
        .getPublicUrl(uploadData.path)

      setForm(prev => ({ ...prev, foto_url: urlData.publicUrl }))
      gravarFotoNoRascunho(urlData.publicUrl)
    } catch (err) {
      trocarPreview('')
      setError(`A foto não subiu: ${err?.message ?? err}. Toque de novo em tirar/escolher a foto.`)
    } finally {
      setUploadingFoto(false)
    }
  }

  // ── Foto trocada direto na lista ────────────────────────────
  // No computador, clicar na foto já abre o seletor de arquivo. No celular abre
  // um menuzinho: o mesmo input não consegue ser câmera e galeria ao mesmo
  // tempo (é o motivo do input com `capture` separado no cadastro).
  function clicarNaFoto(p) {
    if (subindoFoto) return
    if (EH_CELULAR) { setFotoMenu(f => (f?.id === p.id ? null : p)); return }
    alvoFotoRef.current = p.id
    listaFileRef.current?.click()
  }

  function escolherFotoLista(p, origem) {
    alvoFotoRef.current = p.id
    setFotoMenu(null)
    ;(origem === 'camera' ? listaCamRef : listaFileRef).current?.click()
  }

  async function handleFotoLista(e) {
    const file = e.target.files?.[0]
    // Zera o input logo: sem isso, escolher a MESMA foto de novo não dispara o
    // onChange e parece que o sistema ignorou.
    e.target.value = ''
    const alvo = alvoFotoRef.current
    if (!file || !alvo) return
    if (!profile?.empresa_id) { setError('Empresa não identificada para upload.'); return }

    const cortada = await pedirCorte(file)
    if (!cortada) { alvoFotoRef.current = null; return }
    setSubindoFoto(alvo)
    setError(null)
    try {
      const arquivo = await comprimirImagem(cortada)
      const nomeSeguro = (arquivo.name || 'foto.jpg')
        .normalize('NFD').replace(/\p{Diacritic}/gu, '').replace(/[^\w.-]+/g, '_')

      // Mesma teimosia do cadastro: internet de loja oscila, tenta duas vezes.
      let uploadData = null
      let uploadError = null
      for (let tentativa = 0; tentativa < 2; tentativa++) {
        const path = `${profile.empresa_id}/${Date.now()}_${nomeSeguro}`
        const r = await supabase.storage.from('produto-fotos').upload(path, arquivo, { upsert: true })
        uploadData = r.data
        uploadError = r.error
        if (!uploadError) break
      }
      if (uploadError) throw new Error(uploadError.message)

      const { data: urlData } = supabase.storage.from('produto-fotos').getPublicUrl(uploadData.path)
      const url = urlData.publicUrl
      const { error: errUpd } = await supabase.from('produtos').update({ foto_url: url }).eq('id', alvo)
      if (errUpd) throw new Error(errUpd.message)
      setProdutos(prev => prev.map(x => (x.id === alvo ? { ...x, foto_url: url } : x)))
    } catch (err) {
      setError(`A foto não subiu: ${err?.message ?? err}. Toque na foto e tente de novo.`)
    } finally {
      setSubindoFoto(null)
      alvoFotoRef.current = null
    }
  }

  async function removerFotoLista(p) {
    setFotoMenu(null)
    const ok = await confirmar({
      titulo: `Tirar a foto de “${p.nome}”?`,
      texto: 'O item continua no cardápio, só fica sem foto.',
      textoOk: 'Tirar a foto',
    })
    if (!ok) return
    const { error } = await supabase.from('produtos').update({ foto_url: null }).eq('id', p.id)
    if (error) { setError('Não deu pra tirar a foto: ' + error.message); return }
    setProdutos(prev => prev.map(x => (x.id === p.id ? { ...x, foto_url: null } : x)))
  }

  async function handleSubmit(e) {
    e.preventDefault()
    // Salvar com a foto ainda subindo gravava o produto sem foto: o upload
    // terminava depois, com o modal já fechado, e a foto se perdia.
    if (uploadingFoto) { setError('A foto ainda está subindo. Espere aparecer no quadro e salve.'); return }
    // PRODUTO SEM PREÇO DE VENDA.
    //
    // Na Branka (24/09) a atendente cadastrou 24 bebidas digitando o valor no
    // "Preço de custo" — o primeiro campo de dinheiro da tela. Os produtos foram
    // pro cardápio valendo R$ 0,00 e ninguém viu até a hora de vender. Perguntar
    // aqui é o único ponto por onde todo cadastro passa.
    if (!(Number(form.preco_venda) > 0)) {
      const ok = await confirmar({
        titulo: 'Este produto vai aparecer por R$ 0,00',
        texto: 'O "Preço de venda" está vazio — é ele que o cliente paga. O "Preço de custo" é quanto a loja pagou no fornecedor, e não vai pra conta de ninguém. Quer salvar assim mesmo?',
        textoOk: 'Salvar sem preço',
      })
      if (!ok) return
    }
    setSaving(true)
    setError(null)

    const payload = {
      ...form,
      // "Pausado" é um estado só: salvar o cadastro escreve o mesmo valor nos
      // dois campos, senão o produto voltaria a ficar ativo aqui e fora da
      // vitrine (ver togglePausar).
      disponivel_delivery: form.ativo !== false,
      // Sem código = campo vazio no banco (null), nunca string vazia: duas
      // strings vazias bateriam de frente no índice de código único (mig 0283).
      codigo_barras: String(form.codigo_barras ?? '').trim() || null,
      unidades_por_caixa: Number(form.unidades_por_caixa) || 1,
      // Só um dos dois vale: no modo % o custo em R$ vai a zero pra não somar duas vezes.
      preco_custo: form.custo_modo === 'pct' ? 0 : (Number(form.preco_custo) || 0),
      custo_pct_venda: form.custo_modo === 'pct' && form.custo_pct_venda !== ''
        ? Math.max(0, Math.min(100, Number(form.custo_pct_venda) || 0))
        : null,
      preco_venda: Number(form.preco_venda) || 0,
      vendido_por_peso: !!form.vendido_por_peso,
      // Vazio, zero ou maior/igual ao preço = SEM promoção. Guardar um valor que
      // não é menor riscaria o preço e mostraria outro igual do lado (e o banco
      // recusa, mig 0202).
      preco_promocional: (Number(form.preco_promocional) > 0
        && Number(form.preco_promocional) < (Number(form.preco_venda) || 0))
        ? Number(form.preco_promocional) : null,
      destaque: !!form.destaque,
      preco_app: Number(form.preco_app) || 0,
      estoque_minimo: Number(form.estoque_minimo) || 0,
      // Mínimo de unidades por pedido na Loja Online (mig 0452). Vazio = sem mínimo.
      qtd_minima: (form.qtd_minima === '' || form.qtd_minima == null)
        ? null : Math.max(1, Math.floor(Number(form.qtd_minima) || 1)),
      faixas_preco: form.faixas_preco ?? [],
    }
    // `custo_modo` é só da tela (escolhe R$ ou %) — não existe coluna pra ele.
    delete payload.custo_modo

    // Rede de segurança: se o lojista digitou uma categoria nova e salvou direto
    // (sem tocar no "criar categoria"), cria ela aqui. Sem isso o produto ficava
    // com um nome que não existe na lista — sumia do cardápio e da ordenação.
    const catNome = (form.categoria ?? '').trim()
    if (catNome && !categorias.some(c => norm(c.nome) === norm(catNome))) {
      const r = await criarCategoria(catNome)
      if (r.error) {
        setSaving(false)
        setError('Não deu pra criar a categoria “' + catNome + '”: ' + r.error)
        return
      }
      payload.categoria = r.nome
    }

    const { data: saved, error } = editingId
      ? await supabase.from('produtos').update(payload).eq('id', editingId).select('id').single()
      : await supabase.from('produtos').insert(payload).select('id').single()

    if (error) {
      setSaving(false)
      setError(error.message)
      return
    }

    // Reconcilia só os VÍNCULOS com categorias (as opções vivem na tela Complementos).
    // Nunca apagamos/recriamos a categoria aqui — ela é compartilhada entre produtos.
    const produtoId = saved.id
    try {
      const removidos = vincOriginais.filter(o => o.linkId && !vinculos.some(a => a.grupo_id === o.grupo_id))
      for (const r of removidos) await supabase.from('produto_complemento_grupos').delete().eq('id', r.linkId)
      for (const [i, a] of vinculos.entries()) {
        const ov = a.max_override == null || a.max_override === '' ? null : Math.max(1, Number(a.max_override) || 1)
        if (a.linkId) {
          await supabase.from('produto_complemento_grupos').update({ max_override: ov, ordem: i }).eq('id', a.linkId)
        } else {
          await supabase.from('produto_complemento_grupos').insert({ produto_id: produtoId, grupo_id: a.grupo_id, max_override: ov, ordem: i })
        }
      }
    } catch (err) {
      setSaving(false)
      setError('Produto salvo, mas houve erro nos complementos: ' + (err?.message ?? err))
      return
    }

    // Estoque digitado no próprio cadastro (entrada no produto novo, ajuste na edição).
    const erroEstoque = await gravarMovimentoEstoque(produtoId, Boolean(editingId))
    if (erroEstoque) {
      setSaving(false)
      setError('Produto salvo, mas o estoque não foi lançado: ' + erroEstoque)
      return
    }

    setSaving(false)
    fecharModal()
    loadProdutos(search, categoriaFiltro)
  }

  async function handleDelete(p) {
    const ok = await confirmar({
      titulo: `Excluir “${p.nome}”?`,
      texto: 'Apaga o item do cardápio de vez, aqui e no iFood se ele estiver publicado lá. Não dá pra desfazer — pra ter de volta, tem que cadastrar de novo.',
      itens: [`${p.nome}${p.preco_venda ? ` · R$ ${Number(p.preco_venda).toFixed(2)}` : ''}`],
      aviso: 'As vendas antigas continuam certinhas: cada venda guarda o nome e o preço do que foi vendido. Se é só uma pausa (acabou o ingrediente), use o botão Pausar.',
      textoOk: 'Sim, excluir',
    })
    if (!ok) return
    const { error } = await supabase.from('produtos').delete().eq('id', p.id)
    if (!error) { loadProdutos(search, categoriaFiltro); return }

    // Antes da migração 0210 o item já vendido não podia ser apagado, porque a
    // venda dependia do produto pro nome. Hoje a venda guarda o nome, então isso
    // não deveria mais acontecer — se acontecer, é outra coisa, e o erro é dito.
    setError(error.message)
  }

  // Arquivar saiu de cena: excluir apaga de vez e as vendas antigas continuam
  // legíveis sozinhas, porque cada venda guarda o nome e o preço do que vendeu
  // (migração 0210). Sem nada que arquive, a tela "Ver arquivados" só ocupava
  // espaço — e ela estava vazia em todas as lojas. A coluna arquivado_em segue
  // no banco por compatibilidade, sem ninguém escrevendo nela.

  // Cria uma cópia de um produto (com todos os campos + os vínculos de complementos).
  // Se `novaCategoria` vier, a cópia vai pra essa categoria mantendo o nome (usado ao
  // duplicar categoria inteira). Senão, mantém a categoria e acrescenta "(cópia)" no nome.
  // Lança erro pra quem chamou tratar (não mexe em estado de UI aqui).
  async function duplicarProdutoCore(p, novaCategoria = null) {
    // Descarta id/created_at pra o banco gerar novos; o resto (inclusive empresa_id) copia igual.
    // eslint-disable-next-line no-unused-vars
    const { id, created_at, ...rest } = p
    // A cópia nunca nasce arquivada, mesmo se a origem estiver.
    const novo = { ...rest, arquivado_em: null }
    if (novaCategoria != null) novo.categoria = novaCategoria
    else novo.nome = `${p.nome} (cópia)`

    const { data: saved, error } = await supabase
      .from('produtos').insert(novo).select('id').single()
    if (error) throw error

    // Copia os vínculos de complementos (as opções são compartilhadas — só religamos os grupos).
    const { data: links } = await supabase
      .from('produto_complemento_grupos')
      .select('grupo_id, max_override, min_override, ordem')
      .eq('produto_id', p.id)
    if (links?.length) {
      const { error: le } = await supabase
        .from('produto_complemento_grupos')
        .insert(links.map(l => ({ ...l, produto_id: saved.id })))
      if (le) throw le
    }
    return saved.id
  }

  async function handleDuplicarProduto(p) {
    setDuplicandoId(p.id)
    setError(null)
    try {
      await duplicarProdutoCore(p)
      await loadProdutos(search, categoriaFiltro)
    } catch (err) {
      setError('Erro ao duplicar: ' + (err?.message ?? err))
    } finally {
      setDuplicandoId(null)
    }
  }

  // Duplica a categoria inteira: cria "<nome> (cópia)" e replica todos os produtos dela.
  async function handleDuplicarCategoria(c) {
    const { data: prods, error: e0 } = await supabase
      .from('produtos').select('*').eq('categoria', c.nome).is('arquivado_em', null)
    if (e0) { setCategError(e0.message); return }
    const n = prods?.length ?? 0
    const novoNome = `${c.nome} (cópia)`
    const ok = await confirmar({
      titulo: `Duplicar a categoria “${c.nome}”?`,
      texto: `Cria a categoria “${novoNome}” com uma cópia de cada um dos ${n} produto${n === 1 ? '' : 's'} dela.`,
      textoOk: 'Duplicar',
      perigo: false,
      icone: '⧉',
    })
    if (!ok) return

    setDuplicandoCatId(c.id)
    setCategError(null)
    try {
      const { error: e1 } = await supabase.rpc('add_categoria', { p_nome: novoNome })
      if (e1) throw e1
      // Um a um pra também copiar os complementos de cada produto.
      for (const p of (prods ?? [])) await duplicarProdutoCore(p, novoNome)
      await loadCategorias()
      await loadProdutos(search, categoriaFiltro)
    } catch (err) {
      setCategError('Erro ao duplicar categoria: ' + (err?.message ?? err))
    } finally {
      setDuplicandoCatId(null)
    }
  }

  // Sobe/desce o produto DENTRO da categoria dele. Grava a categoria inteira
  // numerada 1..n em vez de so os dois que trocaram: se metade estivesse com
  // ordem e metade com null, a lista pularia de lugar a cada mexida.
  const [reordenando, setReordenando] = useState(null)
  async function moverProduto(prod, dir) {
    const daCategoria = [...produtos]
      .filter(x => (x.categoria ?? '') === (prod.categoria ?? ''))
      .sort((a, b) => {
        const pa = a.ordem ?? Number.MAX_SAFE_INTEGER
        const pb = b.ordem ?? Number.MAX_SAFE_INTEGER
        if (pa !== pb) return pa - pb
        return (a.nome ?? '').localeCompare(b.nome ?? '')
      })
    const i = daCategoria.findIndex(x => x.id === prod.id)
    const j = i + dir
    if (i < 0 || j < 0 || j >= daCategoria.length) return
    ;[daCategoria[i], daCategoria[j]] = [daCategoria[j], daCategoria[i]]

    const novaOrdem = new Map(daCategoria.map((x, k) => [x.id, k + 1]))
    setProdutos(prev => prev.map(x => novaOrdem.has(x.id) ? { ...x, ordem: novaOrdem.get(x.id) } : x))
    setReordenando(prod.id)
    await Promise.all(daCategoria.map((x, k) =>
      supabase.from('produtos').update({ ordem: k + 1 }).eq('id', x.id)))
    setReordenando(null)
  }

  // Ordena os produtos exibidos seguindo a ordem personalizada das categorias.
  // O desempate é SEMPRE pelo nome da categoria antes do nome do produto: duas
  // categorias com a mesma `ordem` iam se misturar item a item e a lista repetia
  // o cabeçalho de cada uma (PICOLES / DOCES / PICOLES / DOCES...).
  const catOrdem = Object.fromEntries(categorias.map(c => [c.nome, c.ordem ?? 999]))
  const produtosOrdenados = [...produtos].sort((a, b) => {
    const oa = catOrdem[a.categoria] ?? 999
    const ob = catOrdem[b.categoria] ?? 999
    if (oa !== ob) return oa - ob
    const porCategoria = (a.categoria ?? '').localeCompare(b.categoria ?? '')
    if (porCategoria !== 0) return porCategoria
    // Ordem manual dentro da categoria (mig 0201). Quem nunca foi ordenado
    // (null) cai no fim, em ordem alfabetica — ninguem precisa arrastar as 78
    // linhas pra comecar a usar.
    const pa = a.ordem ?? Number.MAX_SAFE_INTEGER
    const pb = b.ordem ?? Number.MAX_SAFE_INTEGER
    if (pa !== pb) return pa - pb
    return (a.nome ?? '').localeCompare(b.nome ?? '')
  })
  // Paginação client-side sobre a lista JÁ ordenada pelas categorias
  const produtosPagina = produtosOrdenados.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE)
  const totalPaginas = Math.ceil(produtosOrdenados.length / PAGE_SIZE)
  const usaCasco = produtos.some((p) => p.controla_casco)
  // Nome, Categoria, Custo, Venda, Disponível e ações são fixas.
  const totalColunas = 6 + (MOSTRAR_PRECO_APP ? 1 : 0) + (usaEstoque ? (MOSTRAR_UN_CAIXA ? 2 : 1) : 0) + (usaCasco ? 1 : 0)

  // Categorias: página inteira (antes era um pop-up em tabela com 9 colunas, que
  // obrigava a rolar pro lado e escondia opção). Um cartão por categoria, cada
  // configuração com o próprio nome.
  const rotuloCampo = { fontSize: 12, fontWeight: 700, color: 'var(--text)', marginBottom: 6, display: 'block' }
  const dicaCampo = { fontSize: 11.5, color: 'var(--text-muted)', marginTop: 5, lineHeight: 1.35 }
  const campoNum = { width: 56, padding: '5px 7px', borderRadius: 6, border: '1px solid var(--border)', background: 'var(--input-bg, var(--bg))', color: 'var(--text)', fontSize: 13 }
  const telaCategorias = (
    <div style={{ maxWidth: 1100, margin: '0 auto' }}>
      <div className="page-header">
        <h1>Categorias</h1>
        <button className="btn btn-secondary" onClick={() => setShowCategModal(false)}>← Voltar aos produtos</button>
      </div>

      <form onSubmit={handleSaveCategoria} style={{ display: 'flex', gap: '0.5rem', marginBottom: '1rem', flexWrap: 'wrap' }}>
        <input
          placeholder="Nome da nova categoria"
          value={novaCategoria}
          onChange={(e) => setNovaCategoria(e.target.value)}
          style={{ flex: '1 1 240px' }}
          required
        />
        <button type="submit" className="btn btn-primary" disabled={savingCateg}>
          {savingCateg ? 'Salvando...' : 'Adicionar categoria'}
        </button>
      </form>

      {categError && <p className="error-text">{categError}</p>}

      <details style={{ marginBottom: 16, background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 10, padding: '10px 14px' }}>
        <summary style={{ cursor: 'pointer', fontWeight: 700, fontSize: 13 }}>ℹ️ Como funciona cada opção</summary>
        <div className="cat-ajuda" style={{ marginTop: 10 }}>
          <p style={{ fontSize: 12, color: 'var(--text-muted)', margin: 0 }}>
            🕒 <strong>Horário</strong> — a hora que cada categoria fica disponível para venda. Deixe <strong>em branco</strong> = sempre disponível.
            Ex.: Quentinhas <strong>10:00 às 14:00</strong>, Janta <strong>17:00 às 22:00</strong>.
          </p>
          <p style={{ fontSize: 12, color: 'var(--text-muted)', margin: 0 }}>
            🖨️ <strong>Onde imprime</strong> — <strong>🍳 Cozinha</strong>: sai na térmica da cozinha (o que é preparado
            lá dentro: quentinhas, espetinhos, porções). <strong>🧾 Salão</strong>: sai na impressora da frente, junto
            com a conta. <strong>🚫 Não imprime</strong>: não sai papel nenhum — pro que o próprio garçom pega e dá baixa
            no celular (bebida na geladeira, por exemplo). O item entra na conta do mesmo jeito.
            Quem tem <strong>uma impressora só</strong> pode deixar tudo no Salão: ela imprime tudo, menos o que estiver
            como Não imprime.
          </p>
          <p style={{ fontSize: 12, color: 'var(--text-muted)', margin: 0 }}>
            📅 <strong>Dias</strong> — deixe <strong>tudo desmarcado</strong> pra a categoria aparecer todo dia (é o normal).
            Marque só um dia pra promoção de dia fixo: a <strong>Quarta do Picolé</strong> some sozinha nos outros dias
            e volta sozinha na quarta, sem ninguém ter que pausar item por item.
          </p>
          <p style={{ fontSize: 12, color: 'var(--text-muted)', margin: 0 }}>
            💸 <strong>Sem taxa</strong> — marque as categorias que <strong>não entram na taxa de serviço</strong> da mesa
            (couvert artístico, ingresso, reserva). O item continua na conta e no faturamento normalmente; só fica de fora
            do cálculo da taxa — e sai na comanda com <strong>(isento de taxa)</strong> do lado, pro cliente ver.
          </p>
          <p style={{ fontSize: 12, color: 'var(--text-muted)', margin: 0 }}>
            🏷️ <strong>A partir de ... por R$ ...</strong> — desconto por quantidade <strong>da categoria inteira</strong>. Ex.: espetos,
            a partir de 3 por R$ 3,33: um de carne + um de frango + um de queijo já saem a R$ 3,33 cada. Estoque e custo
            seguem por produto. Preenchido, vale no lugar da faixa de cada produto; vazio, cada produto segue a sua.
          </p>
        </div>
      </details>

      {/* Busca: loja com muita categoria (a Agv tem dezenas) não pode sair
          rolando atrás de uma. Fica colada no topo enquanto a lista rola. */}
      {categorias.length > 5 && (
        <div style={{ position: 'sticky', top: 0, zIndex: 5, background: 'var(--bg)', padding: '8px 0 12px' }}>
          <div style={{ position: 'relative' }}>
            <input
              value={buscaCat}
              onChange={e => setBuscaCat(e.target.value)}
              placeholder={`🔍 Buscar categoria (${categorias.length})`}
              autoComplete="off"
              style={{ width: '100%', padding: '11px 38px 11px 14px', fontSize: 15, borderRadius: 10,
                border: '1.5px solid var(--border)', background: 'var(--surface)', color: 'var(--text)' }}
            />
            {buscaCat && (
              <button type="button" onClick={() => setBuscaCat('')} title="Limpar a busca"
                style={{ position: 'absolute', right: 8, top: '50%', transform: 'translateY(-50%)',
                  border: 'none', background: 'none', cursor: 'pointer', fontSize: 18, color: 'var(--text-muted)' }}>✕</button>
            )}
          </div>
          {buscaCat.trim() && (
            <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 6 }}>
              {categorias.filter(c => norm(c.nome).includes(norm(buscaCat))).length} de {categorias.length} categorias
              {' · '}reordenar fica desligado enquanto a busca está ligada.
            </div>
          )}
        </div>
      )}

      {categorias.length === 0 ? (
        <div className="empty-state">Nenhuma categoria cadastrada.</div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          {categorias.map((c, i) => {
            if (buscaCat.trim() && !norm(c.nome).includes(norm(buscaCat))) return null
            const f = Array.isArray(c.faixas_preco) ? c.faixas_preco[0] : null
            const salvarFaixa = (e) => {
              const linha = e.currentTarget.closest('[data-faixa]')
              salvarFaixaCategoria(c.id, linha.querySelector('[data-q]').value, linha.querySelector('[data-p]').value)
            }
            return (
              <div
                key={c.id}
                onDragOver={(e) => e.preventDefault()}
                onDrop={() => onSoltarCategoria(i)}
                style={{
                  background: dragIdx === i ? 'var(--primary-bg)' : 'var(--surface)',
                  border: '1px solid var(--border)', borderRadius: 12, padding: 16,
                }}
              >
                {/* Topo: arrastar, subir/descer, nome, duplicar/excluir */}
                <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginBottom: 14 }}>
                  <span
                    draggable={!buscaCat.trim()}
                    onDragStart={() => setDragIdx(i)}
                    onDragEnd={() => setDragIdx(null)}
                    title="Arraste para reordenar"
                    style={{ cursor: 'grab', color: 'var(--text-muted)', fontSize: 20, userSelect: 'none', padding: '0 4px' }}
                  >⠿</span>
                  <span style={{ whiteSpace: 'nowrap' }}>
                    <button className="btn btn-secondary btn-sm" title="Subir" disabled={i === 0 || !!buscaCat.trim()} onClick={() => moverCategoria(i, -1)} style={{ padding: '2px 8px' }}>↑</button>{' '}
                    <button className="btn btn-secondary btn-sm" title="Descer" disabled={i === categorias.length - 1 || !!buscaCat.trim()} onClick={() => moverCategoria(i, 1)} style={{ padding: '2px 8px' }}>↓</button>
                  </span>
                  <div style={{ flex: '1 1 200px', fontSize: 16, fontWeight: 700 }}>
                    {editandoCatId === c.id ? (
                      <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                        <input
                          autoFocus
                          value={editandoCatNome}
                          onChange={(e) => setEditandoCatNome(e.target.value)}
                          onKeyDown={(e) => { if (e.key === 'Enter') salvarRenomear(c); else if (e.key === 'Escape') cancelarRenomear() }}
                          style={{ flex: 1, minWidth: 120, padding: '5px 8px', borderRadius: 6, border: '1.5px solid var(--primary)', background: 'var(--input-bg, var(--bg))', color: 'var(--text)' }}
                        />
                        <button className="btn btn-primary btn-sm" disabled={salvandoRenome} onClick={() => salvarRenomear(c)} style={{ padding: '4px 9px' }}>
                          {salvandoRenome ? '...' : 'Salvar'}
                        </button>
                        <button className="btn btn-secondary btn-sm" disabled={salvandoRenome} onClick={cancelarRenomear} style={{ padding: '4px 9px' }}>
                          Cancelar
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => iniciarRenomear(c)}
                        title="Renomear categoria"
                        style={{ display: 'inline-flex', alignItems: 'center', gap: 6, background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text)', font: 'inherit', padding: 0, textAlign: 'left' }}
                      >
                        {c.nome}
                        <span style={{ color: 'var(--text-muted)', fontSize: 12 }}>✎</span>
                      </button>
                    )}
                  </div>
                  <span style={{ whiteSpace: 'nowrap' }}>
                    {(() => {
                      const r = pausaCat[c.nome]
                      const toda = !!r && r.total > 0 && r.pausados === r.total
                      return (
                        <>
                          <button
                            className="btn btn-secondary btn-sm"
                            onClick={() => handlePausarCategoria(c)}
                            disabled={pausandoCatId === c.id || !r?.total}
                            title={toda ? 'Voltar a vender todos os produtos desta categoria' : 'Pausar todos os produtos desta categoria de uma vez'}
                            style={toda ? { borderColor: '#16a34a', color: '#16a34a' } : { borderColor: '#f59e0b', color: '#b45309' }}
                          >
                            {pausandoCatId === c.id ? '...' : toda ? '▶ Reativar' : '⏸ Pausar'}
                          </button>{' '}
                        </>
                      )
                    })()}
                    <button
                      className="btn btn-secondary btn-sm"
                      onClick={() => handleDuplicarCategoria(c)}
                      disabled={duplicandoCatId === c.id}
                      title="Criar uma cópia desta categoria com todos os produtos"
                    >
                      {duplicandoCatId === c.id ? '...' : '⧉ Duplicar'}
                    </button>{' '}
                    <button className="btn btn-danger btn-sm" onClick={() => handleDeleteCategoria(c.id, c.nome)}>
                      Excluir
                    </button>
                  </span>
                </div>

                {/* Configurações: cada uma com nome, quebrando linha em vez de rolar */}
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(250px, 1fr))', gap: 16 }}>
                  <div>
                    <label style={rotuloCampo}>🖨️ Onde imprime</label>
                    <select
                      value={['cozinha', 'nenhum', 'churrasqueira'].includes(c.setor) ? c.setor : 'salao'}
                      onChange={(e) => salvarSetorCategoria(c.id, e.target.value)}
                      className="cat-setor"
                      style={{ width: '100%' }}
                    >
                      <option value="salao">🧾 Salão</option>
                      <option value="cozinha">🍳 Cozinha</option>
                      <option value="churrasqueira">🔥 Churrasqueira</option>
                      <option value="nenhum">🚫 Não imprime</option>
                    </select>
                    <div style={dicaCampo}>Em qual impressora sai o pedido desta categoria.</div>
                  </div>

                  <div>
                    <label style={rotuloCampo}>🕒 Horário disponível</label>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      <input
                        type="time"
                        value={(c.hora_inicio || '').slice(0, 5)}
                        onChange={(e) => salvarHorarioCategoria(c.id, 'hora_inicio', e.target.value)}
                        title="Disponível a partir de"
                        className="cat-hora"
                      />
                      <span style={{ color: 'var(--text-muted)' }}>às</span>
                      <input
                        type="time"
                        value={(c.hora_fim || '').slice(0, 5)}
                        onChange={(e) => salvarHorarioCategoria(c.id, 'hora_fim', e.target.value)}
                        title="Disponível até"
                        className="cat-hora"
                      />
                    </div>
                    <div style={dicaCampo}>Em branco = sempre disponível. Ex.: quentinhas 10:00 às 14:00.</div>
                  </div>

                  <div>
                    <label style={rotuloCampo}>📅 Dias da semana</label>
                    <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                      {DIAS_SEMANA.map((d, idx) => {
                        const marcados = c.dias_semana ?? []
                        const on = marcados.includes(idx)
                        return (
                          <button
                            key={idx}
                            type="button"
                            onClick={() => alternarDiaCategoria(c.id, idx)}
                            title={`${DIAS_NOME[idx]}${on ? '' : ' (desligado)'}`}
                            style={{
                              width: 32, height: 32, borderRadius: 7, cursor: 'pointer', fontSize: 12,
                              fontWeight: 700, lineHeight: 1, padding: 0,
                              border: `1.5px solid ${on ? 'var(--primary)' : 'var(--border)'}`,
                              background: on ? 'var(--primary)' : 'transparent',
                              color: on ? '#fff' : 'var(--text-muted)',
                            }}
                          >{d}</button>
                        )
                      })}
                    </div>
                    <div style={dicaCampo}>Nada marcado = aparece todo dia. Marque só pra promoção de dia fixo.</div>
                  </div>

                  <div>
                    <label style={rotuloCampo}>🏷️ Desconto por quantidade</label>
                    <div data-faixa style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', fontSize: 13 }}>
                      <span style={{ color: 'var(--text-muted)' }}>A partir de</span>
                      <input data-q key={`q${c.id}${f?.qtd_min ?? ''}`} defaultValue={f?.qtd_min ?? ''} onBlur={salvarFaixa} inputMode="numeric" placeholder="3" style={campoNum} />
                      <span style={{ color: 'var(--text-muted)' }}>un. por R$</span>
                      <input data-p key={`p${c.id}${f?.preco ?? ''}`} defaultValue={f ? String(f.preco).replace('.', ',') : ''} onBlur={salvarFaixa} inputMode="decimal" placeholder="3,33" style={campoNum} />
                    </div>
                    <div style={dicaCampo}>Vale pra categoria inteira (pode misturar itens). Vazio = sem desconto.</div>
                  </div>

                  <div>
                    <label style={rotuloCampo}>⚙️ Opções</label>
                    <label
                      style={{ display: 'flex', alignItems: 'center', gap: 7, cursor: 'pointer', fontSize: 13, marginBottom: 8 }}
                      title="Marcado: os itens desta categoria NÃO entram na conta da taxa de serviço (couvert, ingresso)"
                    >
                      <input type="checkbox" checked={!!c.isento_taxa} onChange={(e) => salvarIsentoTaxa(c.id, e.target.checked)} />
                      <span>💸 Sem taxa de serviço <span style={{ color: 'var(--text-muted)' }}>(couvert, ingresso)</span></span>
                    </label>
                    {empresa?.encomenda_ativa && (
                      <label
                        style={{ display: 'flex', alignItems: 'center', gap: 7, cursor: 'pointer', fontSize: 13, marginBottom: 8 }}
                        title="Marcado: o cliente escolhe o DIA da encomenda e o pedido conta no limite do dia (menu Encomendas)"
                      >
                        <input type="checkbox" checked={!!c.sob_encomenda} onChange={(e) => salvarSobEncomenda(c.id, e.target.checked)} />
                        <span>🎂 Sob encomenda <span style={{ color: 'var(--text-muted)' }}>(com data e vaga)</span></span>
                      </label>
                    )}
                    <div style={{ ...dicaCampo, marginTop: 8 }}>
                      Onde cada item vende (salão, mesa, loja online, app) agora se escolhe
                      <strong> em cada produto</strong>, no cadastro dele.
                    </div>
                  </div>
                </div>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )

  if (showCategModal) {
    return <div>{avisoConfirmar}{telaCategorias}</div>
  }


  return (
    <div>
      {avisoConfirmar}
      {corte && <CortadorFoto arquivo={corte.file} onConcluir={fecharCorte} onCancelar={() => fecharCorte(null)} />}
      {/* Inputs da troca de foto pela lista. Ficam fora da tabela: se vivessem
          dentro da linha, o React os recriaria a cada render e o arquivo
          escolhido se perderia no meio do caminho. */}
      <input
        ref={listaFileRef}
        type="file"
        accept="image/*"
        style={{ display: 'none' }}
        onChange={handleFotoLista}
      />
      <input
        ref={listaCamRef}
        type="file"
        accept="image/*"
        capture="environment"
        style={{ display: 'none' }}
        onChange={handleFotoLista}
      />
      <div className="page-header">
        <h1>Produtos</h1>
        <div className="prod-header-acoes">
          <button className="btn btn-secondary" onClick={() => navigate('/banners-ia')}
            title="Crie banners de promoção com IA pra sua Loja Online">
            ✨ Banners com IA
          </button>
          <ImportarCardapioFoto empresaId={profile?.empresa_id} onDone={() => { loadCategorias(); loadProdutos() }} />
          <button className="btn btn-secondary" onClick={() => { setCategError(null); setShowCategModal(true) }}>
            ☰ Categorias
          </button>
          <button className="btn btn-secondary" onClick={() => { setEmbError(null); setShowEmbalagensModal(true) }}>
            + Nova embalagem
          </button>
          <button className="btn btn-primary" onClick={openNew}>
            + Novo produto
          </button>
        </div>
      </div>

      {/* Banner link do cardápio */}
      {linkCardapio && (
        <div style={{
          display: 'flex', alignItems: 'center', gap: '0.75rem',
          background: 'var(--surface-hover)',
          border: '1px solid var(--border, #e5e7eb)',
          borderRadius: '10px', padding: '12px 16px', marginBottom: '1rem',
          flexWrap: 'wrap',
        }}>
          <span style={{ fontSize: 13, fontWeight: 600, whiteSpace: 'nowrap' }}>
            🛒 Link do seu cardápio:
          </span>
          <span style={{
            fontSize: 13, color: 'var(--text-muted, #6b7280)',
            flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
          }}>
            {linkCardapio}
          </span>
          <div style={{ display: 'flex', gap: '0.5rem', flexShrink: 0 }}>
            <button className="btn btn-secondary btn-sm" onClick={copiarLink}>
              {copiadoLink ? '✓ Copiado!' : 'Copiar'}
            </button>
            <a href={linkCardapio} target="_blank" rel="noopener noreferrer" className="btn btn-primary btn-sm">
              Abrir
            </a>
          </div>
        </div>
      )}

      <div className="toolbar">
        <input
          placeholder="Buscar por nome..."
          value={search}
          onChange={(e) => handleSearch(e.target.value)}
        />
        <select
          value={categoriaFiltro}
          onChange={(e) => handleCategoria(e.target.value)}
        >
          <option value="">Todas as categorias</option>
          {categorias.map((c) => (
            <option key={c.id} value={c.nome}>
              {c.nome}
            </option>
          ))}
        </select>
      </div>

      {error && <p className="error-text">{error}</p>}

      {/* tabela-produtos: no celular esconde as colunas de detalhe (col-extra) e
          deixa os botões só com o ícone — o nome do produto é o que importa lá. */}
      <div className="data-table tabela-produtos">
        {loading ? (
          <div className="empty-state">Carregando...</div>
        ) : produtos.length === 0 ? (
          // Cardápio vazio de verdade (sem busca nem filtro) é o único momento
          // em que a pessoa está parada sem saber o que fazer — e é aí que
          // cabe oferecer o atalho do iFood. Com filtro na tela, "nenhum
          // produto" significa só "a busca não achou", então segue o texto seco.
          !search && !categoriaFiltro
            ? <CardapioVazio />
            : <div className="empty-state">Nenhum produto encontrado.</div>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Nome</th>
                <th className="col-extra">Categoria</th>
                {usaCasco && <th className="col-extra">Casco</th>}
                <th className="col-extra">Custo</th>
                <th>Venda</th>
                {MOSTRAR_PRECO_APP && <th className="col-extra">Venda App</th>}
                {usaEstoque && <th className="col-extra">Estoque</th>}
                <th>Disponível</th>
                <th className="prod-acoes-th"></th>
              </tr>
            </thead>
            <tbody>
              {produtosPagina.map((p, idx) => {
                const catAnterior = idx === 0 ? null : produtosPagina[idx - 1].categoria
                const mudouCategoria = p.categoria !== catAnterior
                return (
                  <React.Fragment key={p.id}>
                    {mudouCategoria && (
                      <tr>
                        <td colSpan={totalColunas} style={{
                          padding: '10px 12px 6px',
                          fontWeight: 700,
                          fontSize: 12,
                          letterSpacing: '0.06em',
                          textTransform: 'uppercase',
                          color: 'var(--primary)',
                          background: 'var(--primary-bg)',
                          borderTop: idx !== 0 ? '2px solid var(--border)' : 'none',
                        }}>
                          {p.categoria || 'Sem categoria'}
                        </td>
                      </tr>
                    )}
                    <tr>
                  <td>
                    <div className="prod-nome">
                      {/* Sobe/desce dentro da categoria. Fica escondido enquanto
                          uma busca ou filtro esta ativo: a lista ali nao e a
                          categoria inteira, e trocar posicao no que esta
                          filtrado bagunçaria o que nao aparece. */}
                      {!search && (
                        <div className="prod-ordem">
                          <button
                            type="button" title="Subir na categoria"
                            disabled={reordenando === p.id}
                            onClick={() => moverProduto(p, -1)}
                          >↑</button>
                          <button
                            type="button" title="Descer na categoria"
                            disabled={reordenando === p.id}
                            onClick={() => moverProduto(p, 1)}
                          >↓</button>
                        </div>
                      )}
                      {/* A foto é o botão: clicou, troca (ou põe, se não tem).
                          Sem passar pelo lápis e sem rolar o cadastro inteiro. */}
                      <div style={{ position: 'relative', flexShrink: 0 }}>
                        <button
                          type="button"
                          className="prod-foto-btn"
                          onClick={() => clicarNaFoto(p)}
                          disabled={subindoFoto === p.id}
                          title={p.foto_url ? 'Trocar a foto' : 'Adicionar foto'}
                          aria-label={p.foto_url ? `Trocar a foto de ${p.nome}` : `Adicionar foto em ${p.nome}`}
                        >
                          {p.foto_url ? (
                            <img className="prod-foto" src={p.foto_url} alt={p.nome} />
                          ) : (
                            <div className="prod-foto prod-foto-vazia">📷</div>
                          )}
                          <span className="prod-foto-selo">
                            {subindoFoto === p.id ? '⏳' : (p.foto_url ? '📷' : '+')}
                          </span>
                        </button>
                        {fotoMenu?.id === p.id && (
                          <>
                            {/* Fundo invisível: toque fora fecha o menu. */}
                            <div
                              onClick={() => setFotoMenu(null)}
                              style={{ position: 'fixed', inset: 0, zIndex: 40 }}
                            />
                            <div className="prod-foto-menu">
                              <button type="button" onClick={() => escolherFotoLista(p, 'camera')}>📷 Tirar foto</button>
                              <button type="button" onClick={() => escolherFotoLista(p, 'galeria')}>🖼 Escolher da galeria</button>
                              {p.foto_url && (
                                <button type="button" onClick={() => removerFotoLista(p)} style={{ color: 'var(--danger, #dc2626)' }}>
                                  🗑 Tirar a foto
                                </button>
                              )}
                            </div>
                          </>
                        )}
                      </div>
                      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 4, minWidth: 0 }}>
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                          <button
                            type="button"
                            onClick={() => toggleDestaque(p)}
                            aria-pressed={!!p.destaque}
                            title={p.destaque ? 'Tirar dos destaques da Loja Online' : 'Pôr nos destaques da Loja Online'}
                            style={{ background: 'none', border: 'none', padding: 0, cursor: 'pointer', fontSize: 16, lineHeight: 1,
                              filter: p.destaque ? 'none' : 'grayscale(1)', opacity: p.destaque ? 1 : 0.35 }}
                          >⭐</button>
                          {p.nome}
                        </span>
                        {(compProd[p.id]?.length > 0) && (
                          <button
                            type="button"
                            onClick={() => toggleAbrirComp(p.id)}
                            title="Ver e pausar os complementos"
                            style={{
                              display: 'inline-flex', alignItems: 'center', gap: 5, cursor: 'pointer',
                              padding: '3px 10px', borderRadius: 20, fontWeight: 700, fontSize: 12,
                              border: `1.5px solid ${compAberto.has(p.id) ? '#2563eb' : 'var(--border)'}`,
                              background: compAberto.has(p.id) ? 'rgba(37,99,235,.12)' : 'transparent',
                              color: compAberto.has(p.id) ? '#2563eb' : 'var(--text-muted)',
                            }}
                          >
                            Complementos
                            <span style={{ fontWeight: 800, background: 'rgba(148,163,184,.25)', borderRadius: 20, padding: '0 6px' }}>{compProd[p.id].length}</span>
                            <span style={{ transform: compAberto.has(p.id) ? 'rotate(180deg)' : 'none', transition: 'transform .15s', fontSize: 10 }}>▼</span>
                          </button>
                        )}
                      </div>
                    </div>
                  </td>
                  <td className="col-extra">{p.categoria}</td>
                  {usaCasco && <td className="col-extra">{p.controla_casco ? 'Sim' : 'Não'}</td>}
                  <td className="col-extra">
                    {p.custo_pct_venda != null
                      ? <span title="Custo estimado como % do valor vendido">{Number(p.custo_pct_venda)}% do vendido</span>
                      : `R$ ${Number(p.preco_custo).toFixed(2)}`}
                  </td>
                  <td>
                    {p.preco_promocional > 0 && p.preco_promocional < p.preco_venda ? (
                      <>
                        <s style={{ color: 'var(--text-muted)', fontWeight: 400 }}>
                          R$ {Number(p.preco_venda).toFixed(2)}
                        </s>{' '}
                        <strong style={{ color: '#22c55e' }}>
                          R$ {Number(p.preco_promocional).toFixed(2)}
                        </strong>
                      </>
                    ) : (
                      <PrecoEditavel
                        id={p.id}
                        valor={p.preco_venda}
                        onSalvo={(novo) => setProdutos(prev =>
                          prev.map(x => x.id === p.id ? { ...x, preco_venda: novo } : x))}
                      />
                    )}
                  </td>
                  {MOSTRAR_PRECO_APP && <td className="col-extra">R$ {Number(p.preco_app || 0).toFixed(2)}</td>}
                  {usaEstoque && (
                    <td className="col-extra" title={p.estoque_minimo > 0 ? `Estoque mínimo: ${p.estoque_minimo}` : undefined}>
                      {p.controla_estoque === false ? '—' : (saldoLista.get(p.id) ?? 0)}
                    </td>
                  )}
                  <td>
                    <button
                      type="button"
                      onClick={() => togglePausar(p)}
                      title={p.ativo ? 'Pausar — deixa indisponível pra vender' : 'Ativar — volta a aparecer pra vender'}
                      style={{
                        display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer',
                        padding: '5px 12px', borderRadius: 20, fontWeight: 700, fontSize: 13,
                        border: `1.5px solid ${p.ativo ? '#16a34a' : '#eab308'}`,
                        background: p.ativo ? 'rgba(22,163,74,.12)' : 'rgba(234,179,8,.16)',
                        color: p.ativo ? '#16a34a' : '#a16207',
                      }}
                    >
                      {p.ativo ? '⏸' : '▶'}<span className="btn-label">{p.ativo ? ' Pausar' : ' Ativar'}</span>
                    </button>
                    {!p.ativo && semEstoquePausado(p) && (
                      <span title="Pausado porque o estoque zerou — volta sozinho quando entrar mercadoria"
                        style={{ display: 'block', marginTop: 4, fontSize: 11.5, fontWeight: 700, color: 'var(--danger, #dc2626)' }}>
                        📦 sem estoque
                      </span>
                    )}
                  </td>
                  <td className="prod-acoes-cell">
                    <div className="prod-acoes">
                          <button
                            className="btn btn-secondary btn-sm"
                            onClick={() => openEdit(p)}
                            title="Editar"
                          >
                            ✏️<span className="btn-label"> Editar</span>
                          </button>
                          <button
                            className="btn btn-secondary btn-sm"
                            onClick={() => handleDuplicarProduto(p)}
                            disabled={duplicandoId === p.id}
                            title="Criar uma cópia deste item"
                          >
                            {duplicandoId === p.id ? '...' : <>⧉<span className="btn-label"> Duplicar</span></>}
                          </button>
                          <button
                            className="btn btn-danger btn-sm"
                            onClick={() => handleDelete(p)}
                            title="Excluir"
                          >
                            🗑<span className="btn-label"> Excluir</span>
                          </button>
                    </div>
                  </td>
                </tr>
                {/* Complementos aninhados (grupos + opções) — estilo iFood */}
                {compAberto.has(p.id) && (compProd[p.id]?.length > 0) && (
                  <tr>
                    <td colSpan={11} style={{ padding: 0, background: 'var(--bg-hover)' }}>
                      <div className="prod-comp-lista" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                        {(() => {
                          // Ao buscar, mostra só as opções que casam com o termo (sem acento).
                          // Se o termo casa o NOME da categoria, mostra a categoria inteira.
                          const nt = norm(search.trim())
                          let gruposMostrar = compProd[p.id]
                          if (nt) {
                            const filtrados = compProd[p.id].map(g => {
                              const matched = g.opcoes.filter(o => norm(o.nome).includes(nt))
                              if (matched.length) return { ...g, opcoes: matched }
                              if (norm(g.nome).includes(nt)) return g
                              return null
                            }).filter(Boolean)
                            if (filtrados.length) gruposMostrar = filtrados
                          }
                          const totalGrupos = compProd[p.id].length
                          return gruposMostrar.map(g => {
                          const gPausado = g.disponivel === false
                          const gIdx = compProd[p.id].findIndex(x => x.id === g.id)
                          // buscando, abre tudo pra mostrar o que casou
                          const gAberto = !!nt || gruposListaAbertos.has(`${p.id}:${g.id}`)
                          const qtd = g.max > 1 ? `escolha até ${g.max}` : (g.min > 0 ? 'obrigatório' : 'opcional')
                          return (
                            <div key={g.id} style={{ border: '1px solid var(--border)', borderRadius: 8, overflow: 'hidden', background: 'var(--surface)', opacity: gPausado ? 0.6 : 1 }}>
                              {/* Cabeçalho do grupo (subcategoria) */}
                              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, padding: '8px 12px', background: 'var(--bg)' }}>
                                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flex: 1, minWidth: 0 }}>
                                  {!nt && (
                                    <div style={{ display: 'flex', flexDirection: 'column', gap: 2, flexShrink: 0 }}>
                                      <button type="button" title="Subir grupo" disabled={gIdx <= 0}
                                        onClick={() => moverGrupoLista(p.id, g.id, -1)}
                                        style={{ border: 'none', background: 'none', cursor: gIdx <= 0 ? 'default' : 'pointer', padding: 0, lineHeight: 1, fontSize: 13, opacity: gIdx <= 0 ? 0.25 : 1, color: 'var(--text)' }}>↑</button>
                                      <button type="button" title="Descer grupo" disabled={gIdx >= totalGrupos - 1}
                                        onClick={() => moverGrupoLista(p.id, g.id, 1)}
                                        style={{ border: 'none', background: 'none', cursor: gIdx >= totalGrupos - 1 ? 'default' : 'pointer', padding: 0, lineHeight: 1, fontSize: 13, opacity: gIdx >= totalGrupos - 1 ? 0.25 : 1, color: 'var(--text)' }}>↓</button>
                                    </div>
                                  )}
                                  <div
                                    onClick={() => toggleAbrirGrupo(p.id, g.id)}
                                    style={{ cursor: 'pointer', flex: 1, userSelect: 'none' }}
                                    title={gAberto ? 'Recolher' : 'Ver opções'}
                                  >
                                    <div style={{ fontSize: 14, fontWeight: 800, color: 'var(--text)' }}>
                                      <span style={{ display: 'inline-block', fontSize: 10, marginRight: 6, transition: 'transform .15s', transform: gAberto ? 'rotate(180deg)' : 'none' }}>▼</span>
                                      {g.nome}
                                      {gPausado && <span style={{ color: '#dc2626', fontWeight: 700 }}> · Pausado</span>}
                                    </div>
                                    <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>{qtd} · {g.opcoes.length} {g.opcoes.length === 1 ? 'opção' : 'opções'}</div>
                                  </div>
                                </div>
                                <button
                                  type="button"
                                  onClick={() => togglePausarGrupoLista(p.id, g)}
                                  disabled={pausandoComp === g.id}
                                  style={{
                                    flexShrink: 0, padding: '6px 14px', borderRadius: 20, cursor: 'pointer',
                                    fontWeight: 700, fontSize: 13, border: '1.5px solid',
                                    borderColor: gPausado ? '#16a34a' : '#dc2626',
                                    background: gPausado ? 'rgba(22,163,74,.12)' : 'rgba(239,68,68,.12)',
                                    color: gPausado ? '#16a34a' : '#dc2626',
                                  }}
                                >
                                  {pausandoComp === g.id ? '...' : gPausado ? '▶ Ativar grupo' : '⏸ Pausar grupo'}
                                </button>
                              </div>
                              {/* Opções do grupo */}
                              {gAberto && blocosDeOpcoes(g.opcoes).map(bloco => (
                              <React.Fragment key={bloco.titulo ?? 'unico'}>
                                {/* Bloco ("(Promoção)", "(Doce)"...): faixa colorida pra dar pra ver
                                    onde um acaba e o outro começa, inclusive no celular. */}
                                {bloco.titulo && (
                                  <div style={{
                                    marginTop: 6, padding: '9px 12px', fontSize: 12.5, fontWeight: 800, letterSpacing: 0.4,
                                    textTransform: 'uppercase', color: 'var(--primary)',
                                    background: 'rgba(124,58,237,.10)', borderTop: '2px solid rgba(124,58,237,.35)',
                                    borderLeft: '5px solid var(--primary)',
                                  }}>
                                    {bloco.titulo} <span style={{ fontWeight: 600, color: 'var(--text-muted)' }}>· {bloco.opcoes.length}</span>
                                  </div>
                                )}
                                {bloco.opcoes.map(op => {
                                const oPausado = op.disponivel === false
                                const oMatch = norm(search).length >= 2 && norm(op.nome).includes(norm(search))
                                return (
                                  <div key={op.id} style={{
                                    display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10,
                                    padding: '7px 12px', borderTop: '1px solid var(--border)', opacity: oPausado ? 0.55 : 1,
                                    background: oMatch ? 'rgba(239,68,68,.10)' : 'transparent',
                                  }}>
                                    <div style={{ fontSize: 13, color: oMatch ? '#dc2626' : 'var(--text)', fontWeight: oMatch ? 800 : 400 }}>
                                      {op.nome}
                                      {Number(op.preco_adicional) > 0 && <span style={{ color: 'var(--text-muted)' }}> · +R$ {Number(op.preco_adicional).toFixed(2)}</span>}
                                      {oPausado && <span style={{ color: '#dc2626', fontWeight: 700 }}> · Pausado</span>}
                                    </div>
                                    <button
                                      type="button"
                                      onClick={() => togglePausarOpcaoLista(p.id, g.id, op)}
                                      disabled={pausandoComp === op.id}
                                      style={{
                                        flexShrink: 0, padding: '5px 14px', borderRadius: 20, cursor: 'pointer',
                                        fontWeight: 700, fontSize: 13, border: '1.5px solid',
                                        borderColor: oPausado ? '#16a34a' : '#dc2626',
                                        background: oPausado ? 'rgba(22,163,74,.12)' : 'rgba(239,68,68,.12)',
                                        color: oPausado ? '#16a34a' : '#dc2626',
                                      }}
                                    >
                                      {pausandoComp === op.id ? '...' : oPausado ? '▶ Ativar' : '⏸ Pausar'}
                                    </button>
                                  </div>
                                )
})}
                              </React.Fragment>
                              ))}
                            </div>
                          )
                          })
                        })()}
                      </div>
                    </td>
                  </tr>
                )}
                  </React.Fragment>
                )
              })}
            </tbody>
          </table>
        )}
      </div>

      {totalPaginas > 1 && (
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 12, padding: '16px 0' }}>
          <button className="btn btn-secondary btn-sm" disabled={page === 0} onClick={() => irParaPagina(page - 1)}>
            ← Anterior
          </button>
          <span style={{ fontSize: 13, color: 'var(--text-muted)' }}>
            {page * PAGE_SIZE + 1}–{Math.min((page + 1) * PAGE_SIZE, produtosOrdenados.length)} de {produtosOrdenados.length} produtos
          </span>
          <button className="btn btn-secondary btn-sm" disabled={page + 1 >= totalPaginas} onClick={() => irParaPagina(page + 1)}>
            Próximo →
          </button>
        </div>
      )}

      {showModal && (
        <div className="modal-overlay">
          <div className="modal modal-wide prod-form" onClick={(e) => e.stopPropagation()}>
            <div className="pf-topo">
              <h2>{editingId ? 'Editar produto' : 'Novo produto'}</h2>
              <button
                type="button"
                className="pf-fechar"
                onClick={fecharModal}
                aria-label="Fechar"
              >✕</button>
            </div>
            <form onSubmit={handleSubmit}>
              <div className="form-grid">
                <div className="pf-secao"><span>Produto</span></div>
                <div className="form-field full">
                  <label>Nome</label>
                  <input
                    name="nome"
                    value={form.nome}
                    onChange={handleChange}
                    placeholder="Ex: Café com leite"
                    required
                  />
                </div>

                <div className="form-field full">
                  <label>Descrição (aparece no portal do cliente)</label>
                  <textarea
                    name="descricao"
                    value={form.descricao}
                    onChange={handleChange}
                    rows={2}
                    placeholder="Ex: Cerveja gelada, 350ml, sabor original..."
                    style={{ resize: 'vertical', minHeight: 56 }}
                  />
                </div>

                <div className="form-field full">
                  <label>Foto do produto</label>
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept="image/*"
                    style={{ display: 'none' }}
                    onChange={handleFotoChange}
                  />
                  {/* No celular a câmera precisa de um input PRÓPRIO com `capture`:
                      o mesmo input não consegue ser "galeria" e "câmera" ao mesmo tempo. */}
                  {EH_CELULAR && (
                    <input
                      ref={camInputRef}
                      type="file"
                      accept="image/*"
                      capture="environment"
                      style={{ display: 'none' }}
                      onChange={handleFotoChange}
                    />
                  )}
                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={() => fileInputRef.current?.click()}
                      disabled={uploadingFoto}
                    >
                      {uploadingFoto ? 'Enviando...' : (EH_CELULAR ? '🖼 Escolher da galeria' : 'Escolher foto')}
                    </button>
                    {EH_CELULAR && (
                      <button
                        type="button"
                        className="btn btn-secondary"
                        onClick={() => camInputRef.current?.click()}
                        disabled={uploadingFoto}
                      >
                        {uploadingFoto ? 'Enviando...' : '📷 Tirar foto agora'}
                      </button>
                    )}
                  </div>
                  {(fotoPreview || form.foto_url) && (
                    <div style={{ position: 'relative', display: 'inline-block', marginTop: 8 }}>
                      <img
                        src={fotoPreview || form.foto_url}
                        alt="Foto do produto"
                        className="prod-form-foto"
                        style={{ display: 'block', opacity: uploadingFoto ? 0.5 : 1 }}
                      />
                      {uploadingFoto && (
                        <span style={{
                          position: 'absolute', inset: 0, display: 'flex',
                          alignItems: 'center', justifyContent: 'center',
                          background: 'rgba(0,0,0,.45)', color: '#fff',
                          fontSize: 13, fontWeight: 600, borderRadius: 8,
                        }}>Enviando foto...</span>
                      )}
                    </div>
                  )}
                </div>

                <div className="form-field">
                  <label>Categoria</label>
                  <CategoriaCombobox
                    categorias={categorias}
                    value={form.categoria}
                    onChange={handleChange}
                    onCriar={criarCategoria}
                  />
                </div>

                {/* CÓDIGO DE BARRAS (mig 0283). O leitor é um teclado: clicar
                    aqui e bipar já escreve o número. O Enter que o leitor manda
                    no fim não pode enviar o formulário — senão o produto salva
                    pela metade no meio do cadastro. */}
                <div className="form-field">
                  <label>Código de barras</label>
                  <input
                    name="codigo_barras"
                    value={form.codigo_barras}
                    onChange={handleChange}
                    onKeyDown={e => { if (e.key === 'Enter') e.preventDefault() }}
                    placeholder="Clique aqui e bipe o produto"
                    inputMode="numeric"
                    autoComplete="off"
                  />
                  <small style={{ color: 'var(--text-muted, #888)' }}>
                    Com o código preenchido, basta bipar na Nova venda ou no Salão que o produto cai na sacola.
                  </small>
                </div>

                {/* Embalagem escondida por enquanto (sem utilidade ainda) */}
                {false && (
                <div className="form-field">
                  <label>Embalagem</label>
                  <select
                    name="embalagem"
                    value={form.embalagem}
                    onChange={handleChange}
                  >
                    <option value="">Selecione...</option>
                    {embalagens.map((e) => (
                      <option key={e.id} value={e.nome}>
                        {e.nome}
                      </option>
                    ))}
                  </select>
                </div>
                )}

                {/* ESCONDIDO 13/10/2026: `unidades_por_caixa` nao faz conta nenhuma -
                    nao soma estoque na entrada, nao converte venda, nao mexe em preco.
                    Era so um rotulo, e um campo que nao faz nada so atrapalha quem
                    cadastra. O valor continua gravado no banco (tem loja com 12 e 100
                    salvos); quando a entrada POR CAIXA for feita de verdade, e so
                    trocar o `false` de volta pela condicao antiga. */}
                {MOSTRAR_UN_CAIXA && usaEstoque && form.controla_estoque && (
                <div className="form-field">
                  <label>Unidades por caixa</label>
                  <input
                    type="number"
                    min="1"
                    name="unidades_por_caixa"
                    value={form.unidades_por_caixa}
                    onChange={handleChange}
                  />
                </div>
                )}

                {/* Controla vasilhame escondido por enquanto (sem uso neste contexto) */}
                {false && (
                <div className="form-field">
                  <label>
                    <input
                      type="checkbox"
                      name="controla_casco"
                      checked={form.controla_casco}
                      onChange={handleChange}
                    />{' '}
                    Controla vasilhame (casco)
                  </label>
                </div>
                )}

                {/* A loja desligou o estoque inteiro: escolher produto por
                    produto não faz mais sentido. */}
                {usaEstoque && (
                <div className="form-field">
                  <label>
                    <input
                      type="checkbox"
                      name="controla_estoque"
                      checked={form.controla_estoque}
                      onChange={handleChange}
                    />{' '}
                    Controla estoque{' '}
                    <span style={{ color: 'var(--text-muted, #888)', fontWeight: 400, fontSize: 13 }}>
                      (desmarque p/ self service / prato feito na hora)
                    </span>
                  </label>
                </div>
                )}

                {/* Custo em R$ ou em % do que for cobrado. O % existe pro prato sem
                    preço fixo (comida no peso): a atendente digita o valor na mesa,
                    então o custo só pode ser uma fatia desse valor. */}
                <div className="pf-secao"><span>Preços</span></div>
                {/* O PREÇO DE VENDA VEM PRIMEIRO. Ele estava embaixo e se chamava
                    "Preço Público", enquanto o "Preço de custo" abria a seção — e
                    quem cadastra bebida digitava o valor no custo, deixando o
                    produto a R$ 0,00 no cardápio (Branka, 24/09). */}
                <div className="form-field">
                  <label style={{ color: 'var(--primary)' }}>
                    Preço de venda (R$){' '}
                    <span style={{ fontWeight: 400, fontSize: '0.8em', color: 'var(--text-muted)' }}>
                      o que o cliente paga
                    </span>
                  </label>
                  <CampoDinheiro name="preco_venda" value={form.preco_venda} onChange={handleChange} />
                  {/* VENDIDO POR QUILO (23/10/2026, Agv Grill)
                      Almoço no peso: o preço cadastrado passa a ser o do QUILO e a
                      quantidade da linha vira o peso que a balança mandou. Mora
                      colado no preço de propósito — é o preço que muda de
                      significado, e marcar isso longe dele seria pegadinha. */}
                  <label style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 8,
                    cursor: 'pointer', fontSize: 13 }}>
                    <input type="checkbox" name="vendido_por_peso" checked={!!form.vendido_por_peso}
                      onChange={handleChange} style={{ width: 16, height: 16, cursor: 'pointer' }} />
                    <span>
                      <strong>Vendido por quilo</strong>{' '}
                      <span style={{ color: 'var(--text-muted)' }}>
                        (o preço acima passa a ser por <strong>kg</strong>, e o peso vem da balança)
                      </span>
                    </span>
                  </label>
                </div>

                <div className="form-field">
                  <label>Preço de custo <span style={{ fontWeight: 400, fontSize: '0.8em', color: 'var(--text-muted)' }}>quanto a loja pagou (opcional)</span></label>
                  <div className="pf-toggle">
                    {[['fixo', 'R$ por unidade'], ['pct', '% do valor vendido']].map(([id, lbl]) => (
                      <button key={id} type="button"
                        className={(form.custo_modo || 'fixo') === id ? 'ativo' : ''}
                        onClick={() => setForm(f => ({
                          ...f,
                          custo_modo: id,
                          // Trocar de modo zera o outro campo — senão o produto ficaria
                          // com custo em R$ E em %, e ninguém sabe qual vale.
                          preco_custo: id === 'pct' ? 0 : f.preco_custo,
                          custo_pct_venda: id === 'fixo' ? '' : (f.custo_pct_venda || ''),
                        }))}>
                        {lbl}
                      </button>
                    ))}
                  </div>
                  {(form.custo_modo || 'fixo') === 'pct' ? (
                    <>
                      <input
                        type="number"
                        step="1"
                        min="0"
                        max="100"
                        name="custo_pct_venda"
                        value={form.custo_pct_venda}
                        onChange={handleChange}
                        placeholder="40"
                      />
                      <p style={{ fontSize: 12.5, color: 'var(--text-muted)', margin: '6px 0 0', lineHeight: 1.45 }}>
                        Pra comida no peso e prato sem preço fixo. Ex.: <strong>40</strong> = de cada
                        R$ 100 vendidos deste item, R$ 40 entram como custo no Lucro do dia.
                      </p>
                    </>
                  ) : (
                    <CampoDinheiro name="preco_custo" value={form.preco_custo} onChange={handleChange} />
                  )}
                </div>

                <div className="form-field">
                  <label style={{ color: '#22c55e' }}>
                    Preço promocional (R$){' '}
                    <span style={{ fontWeight: 400, fontSize: '0.8em', color: 'var(--text-muted)' }}>
                      opcional — risca o de cima
                    </span>
                  </label>
                  <CampoDinheiro name="preco_promocional" value={form.preco_promocional}
                    onChange={handleChange} placeholder="sem promoção" />
                  {Number(form.preco_promocional) > 0
                    && Number(form.preco_promocional) >= (Number(form.preco_venda) || 0) && (
                    <span style={{ fontSize: 11.5, color: '#f87171' }}>
                      Tem que ser MENOR que o preço público, senão não é promoção.
                    </span>
                  )}
                  {Number(form.preco_promocional) > 0
                    && Number(form.preco_promocional) < (Number(form.preco_venda) || 0) && (
                    <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                      O cliente vê <s>R$ {Number(form.preco_venda).toFixed(2)}</s>{' '}
                      <strong style={{ color: '#22c55e' }}>R$ {Number(form.preco_promocional).toFixed(2)}</strong>
                    </span>
                  )}
                </div>

                <div className="form-field">
                  <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', color: '#f59e0b' }}>
                    <input type="checkbox" name="destaque" checked={!!form.destaque} onChange={handleChange} style={{ width: 18, height: 18 }} />
                    ⭐ Destaque na Loja Online
                  </label>
                  <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                    Aparece na faixa lá de cima do cardápio, que o cliente arrasta pro lado. Bom pros mais vendidos e pra promoção do dia.
                  </span>
                </div>

                {MOSTRAR_PRECO_APP && (
                <div className="form-field">
                  <label>Preço App (R$) <span style={{fontWeight:400, fontSize:'0.8em', color:'var(--text-muted)'}}>FWC Inter app</span></label>
                  <CampoDinheiro name="preco_app" value={form.preco_app} onChange={handleChange} />
                </div>
                )}

                <div className="form-field full">
                  <label>
                    Preços por quantidade{' '}
                    <span style={{ fontWeight: 400, fontSize: '0.85em', color: 'var(--text-muted)' }}>
                      (opcional)
                    </span>
                  </label>

                  {form.faixas_preco.length > 0 && (
                    <div style={{
                      display: 'grid',
                      gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr) auto',
                      gap: '6px 8px',
                      marginBottom: 8,
                      alignItems: 'center',
                    }}>
                      <span style={{ fontSize: '0.8em', color: 'var(--text-muted)' }}>Qtd mínima</span>
                      <span style={{ fontSize: '0.8em', color: 'var(--text-muted)' }}>Preço (R$)</span>
                      <span />
                      {form.faixas_preco.map((f, i) => (
                        <React.Fragment key={i}>
                          <input
                            type="number"
                            min="2"
                            value={f.qtd_min}
                            onChange={e => {
                              const arr = [...form.faixas_preco]
                              arr[i] = { ...arr[i], qtd_min: Number(e.target.value) }
                              setForm(prev => ({ ...prev, faixas_preco: arr }))
                            }}
                            placeholder="Ex: 10"
                          />
                          <input
                            type="number"
                            step="0.01"
                            min="0"
                            value={f.preco}
                            onChange={e => {
                              const arr = [...form.faixas_preco]
                              arr[i] = { ...arr[i], preco: Number(e.target.value) }
                              setForm(prev => ({ ...prev, faixas_preco: arr }))
                            }}
                            placeholder="Ex: 8.50"
                          />
                          <button
                            type="button"
                            style={{
                              background: 'none',
                              border: 'none',
                              color: 'var(--danger, #e55)',
                              cursor: 'pointer',
                              fontSize: '1.1em',
                              padding: '2px 6px',
                              lineHeight: 1,
                            }}
                            onClick={() => {
                              const arr = form.faixas_preco.filter((_, idx) => idx !== i)
                              setForm(prev => ({ ...prev, faixas_preco: arr }))
                            }}
                            title="Remover faixa"
                          >
                            ✕
                          </button>
                        </React.Fragment>
                      ))}
                    </div>
                  )}

                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => setForm(prev => ({
                      ...prev,
                      faixas_preco: [...prev.faixas_preco, { qtd_min: '', preco: '' }],
                    }))}
                  >
                    + Adicionar faixa de preço
                  </button>
                </div>

                {/* Quantidade em estoque direto aqui: cadastrou o item, já diz quantos
                    tem — sem precisar abrir a tela Estoque só pra isso. */}
                {usaEstoque && form.controla_estoque && <div className="pf-secao"><span>Estoque</span></div>}
                {usaEstoque && form.controla_estoque && (
                <div className="form-field">
                  <label>
                    {editingId ? 'Quantidade em estoque (contagem)' : 'Quantidade em estoque'}
                  </label>
                  <input
                    type="number"
                    step="0.01"
                    min="0"
                    value={estoqueQtd}
                    onChange={(e) => setEstoqueQtd(e.target.value)}
                    placeholder={editingId
                      ? (carregandoSaldo ? 'carregando saldo...' : `tem ${estoqueSaldo} hoje — deixe vazio pra não mexer`)
                      : 'ex.: 20 (deixe vazio se não quiser lançar agora)'}
                  />
                  <p style={{ fontSize: 12.5, color: 'var(--text-muted)', margin: '6px 0 0' }}>
                    {editingId
                      ? <>Digite <b>quanto tem na prateleira agora</b>. A gente lança só a diferença pro saldo atual ({carregandoSaldo ? '...' : estoqueSaldo}) como ajuste de inventário.</>
                      : <>Entra como <b>entrada de estoque</b> assim que salvar. Depois é só usar a tela Estoque pra novas compras.</>}
                  </p>
                  {estoqueQtd !== '' && Number(estoqueQtd) !== (editingId ? estoqueSaldo : 0) && Number.isFinite(Number(estoqueQtd)) && (
                    <p style={{ fontSize: 12.5, margin: '4px 0 0', fontWeight: 700,
                      color: Number(estoqueQtd) > (editingId ? estoqueSaldo : 0) ? '#16a34a' : '#e11d48' }}>
                      {Number(estoqueQtd) > (editingId ? estoqueSaldo : 0) ? '↑ entrada de ' : '↓ saída de '}
                      {Math.abs(Number(estoqueQtd) - (editingId ? estoqueSaldo : 0))}
                    </p>
                  )}
                </div>
                )}

                {/* Estoque mínimo só quando controla estoque */}
                {usaEstoque && form.controla_estoque && (
                <div className="form-field">
                  <label>Estoque mínimo</label>
                  <input
                    type="number"
                    step="0.01"
                    min="0"
                    name="estoque_minimo"
                    value={form.estoque_minimo}
                    onChange={handleChange}
                  />
                </div>
                )}

                {/* Mínimo por pedido: só em loja que vende sob encomenda (mig 0452) */}
                {empresa?.encomenda_ativa && (
                <div className="form-field">
                  <label>Quantidade mínima por pedido</label>
                  <input
                    type="number"
                    min="1"
                    step="1"
                    name="qtd_minima"
                    value={form.qtd_minima ?? ''}
                    onChange={handleChange}
                    placeholder="Ex: 20 (vazio = sem mínimo)"
                  />
                </div>
                )}

                <div className="pf-secao"><span>Venda</span></div>
                <div className="form-field">
                  <label style={{ display: 'block', marginBottom: 6 }}>Disponibilidade</label>
                  <button
                    type="button"
                    onClick={() => {
                      const orig = editingId ? produtos.find(x => x.id === editingId) : null
                      if (!form.ativo && orig && !orig.ativo && semEstoquePausado(orig)) { avisarSemEstoque(orig); return }
                      setForm(f => ({ ...f, ativo: !f.ativo }))
                    }}
                    style={{
                      display: 'inline-flex', alignItems: 'center', gap: 8, cursor: 'pointer',
                      padding: '9px 16px', borderRadius: 10, fontWeight: 700, fontSize: 14,
                      border: `1.5px solid ${form.ativo ? '#16a34a' : '#eab308'}`,
                      background: form.ativo ? 'rgba(22,163,74,.12)' : 'rgba(234,179,8,.16)',
                      color: form.ativo ? '#16a34a' : '#a16207',
                    }}
                  >
                    {form.ativo ? '⏸ Pausar item' : '▶ Ativar item'}
                  </button>
                  <p style={{ fontSize: 12.5, color: 'var(--text-muted)', margin: '6px 0 0' }}>
                    {form.ativo
                      ? 'Item aparecendo pra vender. Pause quando faltar / ficar indisponível.'
                      : 'Item pausado — não aparece pra vender. Dê play pra voltar.'}
                    {' '}(Isto não é estoque — estoque é o "Controla estoque" acima.)
                  </p>
                </div>

                {/* ONDE VENDE (mig 0384): cada produto escolhe os canais. Antes era a
                    categoria inteira ("só no salão"), e quem tinha item de salão e item
                    de delivery na mesma categoria precisava criar categoria separada. */}
                <div className="form-field full">
                  <label style={{ display: 'block', marginBottom: 6 }}>Onde este produto vende</label>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))', gap: 10 }}>
                    {CANAIS_VENDA.map(c => (
                      <div key={c.campo}>
                        <label style={{ fontSize: 12.5, fontWeight: 700, display: 'block', marginBottom: 4 }}>{c.nome}</label>
                        <select
                          value={form[c.campo] === false ? 'nao' : 'sim'}
                          onChange={e => setForm(f => ({ ...f, [c.campo]: e.target.value === 'sim' }))}
                          style={{ width: '100%', fontWeight: 700,
                            color: form[c.campo] === false ? '#a16207' : '#16a34a' }}
                        >
                          <option value="sim">✅ Disponível</option>
                          <option value="nao">🚫 Indisponível</option>
                        </select>
                        <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 3 }}>{c.texto}</div>
                      </div>
                    ))}
                  </div>
                </div>

                {/* Complementos: escolher categorias já criadas (as opções vivem na tela Complementos) */}
                <div className="form-field full" style={{ borderTop: '1px solid var(--border)', paddingTop: 12, marginTop: 4 }}>
                  <label style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                    <span>
                      Complementos{' '}
                      <span style={{ fontWeight: 400, fontSize: '0.8em', color: 'var(--text-muted)' }}>
                        (escolha categorias já criadas — ex.: Proteínas, Saladas)
                      </span>
                    </span>
                  </label>

                  {vinculos.length === 0 && (
                    <p style={{ fontSize: 13, color: 'var(--text-muted)', margin: '6px 0 0' }}>
                      Nenhuma categoria neste produto. Use o seletor abaixo pra adicionar. As opções de
                      cada categoria são criadas/editadas no menu <b>Complementos</b>.
                    </p>
                  )}

                  {vinculos.map((v, i) => {
                    const aberta = grupoAberto === v.grupo_id
                    const ops = opcoesPorGrupo[v.grupo_id]
                    const usos = usosPorGrupo[v.grupo_id] ?? 0
                    return (
                    <div key={v.grupo_id} style={{ border: '1px solid var(--border)', borderRadius: 10, marginTop: 8, background: 'var(--surface-hover)' }}>
                     <div className="pf-vinculo" style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) 120px auto', gap: 8, alignItems: 'center', padding: '8px 12px' }}>
                      {/* Clicar abre os sabores da categoria pra editar aqui mesmo. A setinha
                          sozinha (▸) era pequena demais: no celular o lojista não percebia que
                          dava pra abrir. Agora é um botão escrito, na cor do sistema. */}
                      <button type="button" onClick={() => abrirOpcoes(v.grupo_id)}
                        aria-expanded={aberta}
                        title="Ver e editar as opções desta categoria"
                        style={{ background: 'none', border: 'none', padding: 0, minWidth: 0, cursor: 'pointer', color: 'var(--text)', display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 6, textAlign: 'left' }}>
                        <span style={{ fontWeight: 700, maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{v.nome}</span>
                        <span style={{
                          display: 'inline-flex', alignItems: 'center', gap: 5, padding: '5px 12px', borderRadius: 20,
                          fontSize: 12.5, fontWeight: 700, whiteSpace: 'nowrap', border: '1.5px solid var(--primary)',
                          color: aberta ? '#fff' : 'var(--primary)', background: aberta ? 'var(--primary)' : 'rgba(124,58,237,.08)',
                        }}>
                          {aberta ? '▲ Fechar opções' : `▼ Ver opções${ops ? ` (${ops.length})` : ''}`}
                        </span>
                      </button>
                      <label style={{ fontSize: 12, color: 'var(--text-muted)', display: 'flex', alignItems: 'center', gap: 6 }}>
                        máx.:
                        <input type="number" min="1" style={{ width: 60 }}
                          value={v.max_override ?? ''}
                          placeholder={String(v.max_grupo)}
                          onChange={e => { const val = e.target.value; setVinculos(prev => prev.map((x, j) => j === i ? { ...x, max_override: val === '' ? null : (Number(val) || 1) } : x)) }} />
                      </label>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        <button type="button" className="btn btn-secondary btn-sm" title="Subir" disabled={i === 0}
                          onClick={() => moverVinculo(i, -1)}>↑</button>
                        <button type="button" className="btn btn-secondary btn-sm" title="Descer" disabled={i === vinculos.length - 1}
                          onClick={() => moverVinculo(i, 1)}>↓</button>
                        <button type="button" className="btn btn-danger btn-sm"
                          onClick={() => setVinculos(prev => prev.filter((_, j) => j !== i))}>
                          Tirar
                        </button>
                      </div>
                     </div>

                     {aberta && (
                      <div style={{ borderTop: '1px solid var(--border)', padding: '10px 12px', background: 'var(--surface)', borderRadius: '0 0 10px 10px' }}>
                        {usos > 1 && (
                          <p style={{ fontSize: 12, color: 'var(--warning, #d97706)', margin: '0 0 8px' }}>
                            ⚠ Esta lista é usada em <b>{usos} produtos</b> — o que mudar aqui vale pra todos eles.
                          </p>
                        )}
                        {!ops && <p style={{ fontSize: 13, color: 'var(--text-muted)', margin: 0 }}>Carregando os sabores…</p>}
                        {ops?.length === 0 && (
                          <p style={{ fontSize: 13, color: 'var(--text-muted)', margin: '0 0 8px' }}>
                            Esta categoria ainda não tem nenhum sabor. Cadastre o primeiro aí embaixo.
                          </p>
                        )}
                        {(ops ?? []).map(op => (
                          <div key={op.id} style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) 118px auto auto', gap: 6, alignItems: 'center', marginBottom: 6, opacity: op.disponivel === false ? 0.55 : 1 }}>
                            <input defaultValue={op.nome} disabled={opcaoOcupada === op.id}
                              onBlur={e => { const val = e.target.value.trim(); if (val && val !== op.nome) salvarOpcao(v.grupo_id, op, { nome: val }) }} />
                            <label style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 12, color: 'var(--text-muted)' }}>
                              + R$
                              <input type="number" step="0.01" min="0" style={{ width: 66 }} placeholder="0,00"
                                defaultValue={Number(op.preco_adicional) ? Number(op.preco_adicional) : ''}
                                onBlur={e => {
                                  const val = Number(String(e.target.value).replace(',', '.')) || 0
                                  if (val !== Number(op.preco_adicional ?? 0)) salvarOpcao(v.grupo_id, op, { preco_adicional: val })
                                }} />
                            </label>
                            <button type="button" className="btn btn-secondary btn-sm" disabled={opcaoOcupada === op.id}
                              title={op.disponivel === false ? 'Voltar a vender' : 'Pausar (acabou)'}
                              onClick={() => salvarOpcao(v.grupo_id, op, { disponivel: op.disponivel === false })}>
                              {op.disponivel === false ? '▶' : '❚❚'}
                            </button>
                            <button type="button" className="btn btn-danger btn-sm" title="Apagar da lista"
                              disabled={opcaoOcupada === op.id} onClick={() => apagarOpcao(v.grupo_id, op)}>✕</button>
                          </div>
                        ))}

                        {ops && (
                          <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) 118px auto', gap: 6, alignItems: 'center', marginTop: 10, paddingTop: 10, borderTop: '1px dashed var(--border)' }}>
                            <input placeholder="Novo sabor (ex.: Manga)" value={novaOpcao.nome}
                              onChange={e => setNovaOpcao(n => ({ ...n, nome: e.target.value }))}
                              onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); adicionarOpcao(v.grupo_id) } }} />
                            <input type="number" step="0.01" min="0" placeholder="+ R$ 0,00" value={novaOpcao.preco}
                              onChange={e => setNovaOpcao(n => ({ ...n, preco: e.target.value }))}
                              onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); adicionarOpcao(v.grupo_id) } }} />
                            <button type="button" className="btn btn-primary btn-sm"
                              disabled={!novaOpcao.nome.trim() || opcaoOcupada === 'nova'}
                              onClick={() => adicionarOpcao(v.grupo_id)}>
                              {opcaoOcupada === 'nova' ? 'Criando…' : '+ Adicionar'}
                            </button>
                          </div>
                        )}
                        <p style={{ fontSize: 11.5, color: 'var(--text-muted)', margin: '8px 0 0' }}>
                          Os sabores salvam sozinhos, na hora — não precisa clicar em Salvar embaixo.
                          Deixe o preço em branco (ou 0) pra sabor que não cobra a mais.
                        </p>
                      </div>
                     )}
                    </div>
                    )
                  })}
                  {vinculos.length > 1 && (
                    <p style={{ fontSize: 12, color: 'var(--text-muted)', margin: '8px 0 0' }}>
                      Use <b>↑ ↓</b> pra mudar a ordem que os grupos aparecem pro cliente (ex.: sabores em cima, bordas embaixo). Salve pra valer.
                    </p>
                  )}

                  {catsEmpresa.filter(c => !vinculos.some(v => v.grupo_id === c.id)).length > 0 && (
                    <select value="" style={{ marginTop: 10, maxWidth: 340 }}
                      onChange={e => {
                        const gid = e.target.value; if (!gid) return
                        const c = catsEmpresa.find(x => x.id === gid)
                        setVinculos(prev => [...prev, { linkId: null, grupo_id: gid, nome: c?.nome ?? '', max_grupo: c?.max ?? 1, max_override: null }])
                        e.target.value = ''
                      }}>
                      <option value="">+ Adicionar categoria…</option>
                      {catsEmpresa.filter(c => !vinculos.some(v => v.grupo_id === c.id)).map(c => (
                        <option key={c.id} value={c.id}>{c.nome}</option>
                      ))}
                    </select>
                  )}
                  <p style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 8 }}>
                    Clique no <b>nome da categoria</b> pra criar sabor novo, apagar, pausar o que
                    acabou e mexer no preço. Pra criar uma categoria <b>nova</b>, vá no menu <b>Complementos</b>.
                    O “máx.” aqui é só deste produto (ex.: Proteínas 1 na P e 2 na M/G).
                  </p>
                </div>
              </div>

              {error && <p className="error-text">{error}</p>}

              <div className="modal-actions pf-acoes">
                {/* O que segura a pessoa é a dúvida "será que salvou?". A barra
                    fica colada embaixo e diz, na hora, que tem coisa esperando. */}
                <span className="pf-acoes-aviso">
                  {JSON.stringify(form) !== formAoAbrir.current
                    ? '● Alterações não salvas'
                    : ''}
                </span>
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={fecharModal}
                >
                  Cancelar
                </button>
                <button type="submit" className="btn btn-primary" disabled={saving || uploadingFoto}>
                  {saving ? 'Salvando...' : (uploadingFoto ? 'Enviando foto...' : 'Salvar')}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Categoria com produtos dentro: escolher o destino antes de excluir */}
      {catExcluir && (
        <div className="modal-overlay" onMouseDown={e => { if (e.target === e.currentTarget && !excluindoCat) setCatExcluir(null) }}>
          <div className="modal" style={{ maxWidth: 460 }}>
            <h2 style={{ marginTop: 0, fontSize: 18 }}>Excluir a categoria “{catExcluir.nome}”</h2>
            <p style={{ fontSize: 14, color: 'var(--text-muted)', lineHeight: 1.5 }}>
              Ela tem <strong>{catExcluir.qtd} produto(s)</strong> dentro. Pra onde eles vão?
            </p>

            <label style={{ display: 'block', fontSize: 13, marginBottom: 6 }}>Mover os produtos para</label>
            <select
              value={catExcluir.destino}
              onChange={e => setCatExcluir(c => ({ ...c, destino: e.target.value }))}
              style={{ width: '100%', padding: '10px', borderRadius: 8, border: '1px solid var(--border)',
                       background: 'var(--input-bg, var(--bg))', color: 'var(--text)', fontSize: 14 }}
            >
              <option value=''>Escolha uma categoria…</option>
              {categorias.filter(c => c.nome !== catExcluir.nome).map(c => (
                <option key={c.id} value={c.nome}>{c.nome}</option>
              ))}
            </select>

            {categError && (
              <p style={{ color: 'var(--danger)', fontSize: 13, marginTop: 10, marginBottom: 0 }}>{categError}</p>
            )}

            <div style={{ display: 'flex', gap: 8, marginTop: 18, flexWrap: 'wrap' }}>
              <button className="btn btn-secondary" disabled={excluindoCat} onClick={() => { setCategError(null); setCatExcluir(null) }}>
                Cancelar
              </button>
              <button className="btn btn-danger" disabled={excluindoCat} onClick={() => confirmarExclusaoCategoria(true)}
                title="Apaga a categoria e os produtos dela">
                🗑 Excluir tudo
              </button>
              <button className="btn btn-primary" style={{ marginLeft: 'auto' }} disabled={excluindoCat}
                onClick={() => confirmarExclusaoCategoria(false)}>
                {excluindoCat ? 'Movendo…' : 'Mover e excluir a categoria'}
              </button>
            </div>
          </div>
        </div>
      )}

      {showEmbalagensModal && (
        <div className="modal-overlay" onClick={() => setShowEmbalagensModal(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h2>Embalagens</h2>

            <form onSubmit={handleAddEmbalagem} style={{ display: 'flex', gap: '0.5rem', marginBottom: '1rem' }}>
              <input
                placeholder="Nome da nova embalagem"
                value={novaEmbalagem}
                onChange={(e) => setNovaEmbalagem(e.target.value)}
                style={{ flex: 1 }}
                required
              />
              <button type="submit" className="btn btn-primary" disabled={savingEmb}>
                {savingEmb ? 'Salvando...' : 'Adicionar'}
              </button>
            </form>

            {embError && <p className="error-text">{embError}</p>}

            <div className="data-table">
              {embalagens.length === 0 ? (
                <div className="empty-state">Nenhuma embalagem cadastrada.</div>
              ) : (
                <table>
                  <tbody>
                    {embalagens.map((e) => (
                      <tr key={e.id}>
                        <td>{e.nome}</td>
                        <td style={{ textAlign: 'right' }}>
                          <button
                            className="btn btn-danger btn-sm"
                            onClick={() => handleDeleteEmbalagem(e.id, e.nome)}
                          >
                            Excluir
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>

            <div className="modal-actions">
              <button className="btn btn-secondary" onClick={() => setShowEmbalagensModal(false)}>
                Fechar
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

// ─────────────────────────────────────────────────────────────────────────────
// Cardápio vazio — o momento em que a loja nova empaca
//
// A tela dizia só "Nenhum produto encontrado" e oferecia "+ Novo produto":
// cadastrar 200 itens à mão. Quem já vende no iFood tem o cardápio inteiro
// pronto lá, com foto, e o sistema sabe importar (Catálogo → Cardápio iFood) —
// mas esse menu SÓ APARECE depois que o iFood está conectado.
//
// Ou seja: quem mais ganharia com o atalho era justamente quem não conseguia
// descobrir que ele existe. O dono do sistema levantou isso montando a loja de
// uma conveniência (23/09), e vale pra maioria das lojas novas.
//
// Aparece só com o cardápio REALMENTE vazio e some sozinho no primeiro produto.
function CardapioVazio() {
  const navigate = useNavigate()
  const { empresa } = useAuth()
  const ifoodAtivo = useIfoodAtivo(empresa?.id)

  return (
    <div className="empty-state" style={{ padding: '30px 20px', textAlign: 'center' }}>
      <div style={{ fontSize: 15, fontWeight: 700, color: 'var(--text)', marginBottom: 6 }}>
        Seu cardápio ainda está vazio
      </div>
      <div style={{ fontSize: 13.5, color: 'var(--text-muted)', marginBottom: 20 }}>
        Cadastre os produtos pra loja online poder vender.
      </div>

      <div style={{
        maxWidth: 440, margin: '0 auto', padding: '16px 18px', borderRadius: 12,
        background: 'rgba(234,88,12,.08)', border: '1px solid rgba(234,88,12,.35)', textAlign: 'left',
      }}>
        <div style={{ fontSize: 14, fontWeight: 800, color: '#ea580c', marginBottom: 6 }}>
          🛵 Já vende no iFood?
        </div>
        <div style={{ fontSize: 13, color: 'var(--text-muted)', lineHeight: 1.5, marginBottom: 12 }}>
          {ifoodAtivo
            ? 'Sua loja já está conectada. Dá pra trazer o cardápio de lá com as fotos, sem digitar nada.'
            : 'Conecte sua loja e traga o cardápio pronto de lá, com as fotos — em vez de cadastrar produto por produto.'}
        </div>
        <button
          type="button"
          className="btn btn-primary btn-sm"
          onClick={() => navigate(ifoodAtivo ? '/cardapio-ifood' : '/loja-integracoes')}
        >
          {ifoodAtivo ? 'Trazer cardápio do iFood' : 'Conectar meu iFood'}
        </button>
      </div>
    </div>
  )
}
