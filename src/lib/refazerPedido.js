// "Pedir de novo": monta a sacola da Loja Online a partir dos itens de um pedido
// que ja existe (PIX que venceu, cliente que esqueceu de pagar).
//
// O checkout guarda a sacola no aparelho (sacola_pix_<id>), mas isso some quando
// o cliente abre o link em outro navegador, limpa o celular ou volta no dia
// seguinte. Os itens do pedido ficam no banco, entao a sacola sai de la.
//
// O formato e o mesmo que a Loja Online grava em `sacola_<empresaId>`. Quando a
// loja abre, ela reconfere tudo contra o cardapio de AGORA: produto que saiu
// some (com aviso), item simples volta com o preco de hoje.

// O checkout grava o nome do item com as escolhas dobradas: "Quentinha (Frango, Arroz)".
// A sacola quer so "Quentinha".
function nomeBase(item) {
  const nome = String(item.nome ?? '')
  const comps = Array.isArray(item.complementos) ? item.complementos : []
  if (!comps.length) return nome
  const i = nome.lastIndexOf(' (')
  return i > 0 && nome.endsWith(')') ? nome.slice(0, i) : nome
}

export function sacolaDoPedido(pedido) {
  const itens = Array.isArray(pedido?.itens) ? pedido.itens : []
  const sacola = {}
  for (const it of itens) {
    const id = it.produto_id ?? it.id
    if (id == null) continue
    const comps = Array.isArray(it.complementos) ? it.complementos : []
    // Mesma regra de chave da Loja Online: com escolhas, id + opcoes (e quantidade de cada).
    const key = comps.length && comps.every(c => c?.opcaoId != null)
      ? `${id}::${comps.map(c => `${c.opcaoId}x${c.qtd ?? 1}`).sort().join('-')}`
      : String(id)
    sacola[key] = {
      key, id, nome: nomeBase(it),
      preco: Number(it.preco_unitario ?? it.preco ?? 0),
      complementos: comps,
      quantidade: Number(it.quantidade) || 1,
      observacao: it.observacao || '',
    }
  }
  return sacola
}

// Poe a sacola no aparelho e deixa a loja abrir ja com ela na tela.
// Devolve true se tinha o que restaurar.
export function prepararPedirDeNovo(pedido) {
  try {
    // 1) a sacola que o checkout guardou neste aparelho (traz tudo, ate foto)
    const g = JSON.parse(localStorage.getItem(`sacola_pix_${pedido.id}`) || 'null')
    if (g?.sacola) {
      localStorage.setItem(`sacola_${pedido.empresa_id}`, g.sacola)
      if (g.rascunho) localStorage.setItem('fwc_checkout_draft', g.rascunho)
      sessionStorage.setItem('dloja-abrir-sacola', '1')
      return true
    }
    // 2) outro aparelho / armazenamento limpo: refaz pelos itens do pedido
    const sacola = sacolaDoPedido(pedido)
    if (Object.keys(sacola).length) {
      localStorage.setItem(`sacola_${pedido.empresa_id}`, JSON.stringify(sacola))
      sessionStorage.setItem('dloja-abrir-sacola', '1')
      return true
    }
  } catch { /* sem armazenamento: so volta pra loja */ }
  return false
}
