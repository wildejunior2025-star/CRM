import { useEffect, useRef, useState } from 'react'
import { supabase, fetchAll } from '../lib/supabaseClient'

// Botão "Importar cardápio por foto" (tela Produtos).
//
// Quem abre a loja tira foto do cardápio de papel/lousa/Instagram; a IA lê e monta
// categorias + produtos + preços; a pessoa CONFERE e corrige na tela; só então grava.
// Pensado pra o Wilde poder delegar a abertura de loja (ele montava o cardápio na mão).
// A leitura mora na edge function `importar-cardapio-foto` (não grava nada).
//
// Fotos de celular passam de 5 MB e a IA recusa: reduzimos aqui antes de mandar.

const norm = (s) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim()
const brl = (v) => (v === '' || v == null ? '' : String(v).replace('.', ','))
const num = (v) => Number(String(v ?? '').replace(/\./g, '').replace(',', '.')) || 0

function lerComoBase64(file) {
  return new Promise((res, rej) => {
    const r = new FileReader()
    r.onload = () => res(String(r.result).split(',')[1] || '')
    r.onerror = rej
    r.readAsDataURL(file)
  })
}

// Reduz foto grande (lado maior 2000px, JPEG 85%). PDF passa direto.
async function prepararArquivo(file) {
  if (file.type === 'application/pdf') return { base64: await lerComoBase64(file), mimetype: 'application/pdf' }
  const url = URL.createObjectURL(file)
  try {
    const img = await new Promise((res, rej) => {
      const i = new Image()
      i.onload = () => res(i)
      i.onerror = () => rej(new Error('Não consegui abrir uma das fotos.'))
      i.src = url
    })
    const maxLado = 2000
    const escala = Math.min(1, maxLado / Math.max(img.width, img.height))
    const c = document.createElement('canvas')
    c.width = Math.round(img.width * escala)
    c.height = Math.round(img.height * escala)
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height)
    const dataUrl = c.toDataURL('image/jpeg', 0.85)
    return { base64: dataUrl.split(',')[1], mimetype: 'image/jpeg' }
  } finally {
    URL.revokeObjectURL(url)
  }
}

export default function ImportarCardapioFoto({ empresaId, onDone }) {
  const [show, setShow] = useState(false)
  const [step, setStep] = useState('upload') // 'upload' | 'lendo' | 'revisar' | 'salvando' | 'pronto'
  const [arquivos, setArquivos] = useState([])
  const [erro, setErro] = useState(null)
  const [avisos, setAvisos] = useState([])
  const [cats, setCats] = useState([]) // [{ nome, produtos: [{ nome, preco, descricao, incluir, jaExiste }] }]
  const [resumo, setResumo] = useState(null)
  const existentesRef = useRef({ cats: [], prods: new Set(), maxOrdem: 0 })

  function abrir() {
    setStep('upload'); setArquivos([]); setErro(null); setAvisos([]); setCats([]); setResumo(null); setShow(true)
  }

  // Ctrl+V cola foto (print/foto copiada) enquanto está na tela de envio.
  useEffect(() => {
    if (!show || step !== 'upload') return
    function onPaste(e) {
      const fs = [...(e.clipboardData?.files ?? [])].filter(f => f.type.startsWith('image/'))
      if (fs.length) setArquivos(a => [...a, ...fs].slice(0, 6))
    }
    window.addEventListener('paste', onPaste)
    return () => window.removeEventListener('paste', onPaste)
  }, [show, step])

  async function ler() {
    if (!arquivos.length) return
    setErro(null); setStep('lendo')
    try {
      const [{ data: cs }, pr] = await Promise.all([
        supabase.from('categorias').select('nome, ordem').eq('empresa_id', empresaId),
        fetchAll(() => supabase.from('produtos').select('nome, categoria, ordem').eq('empresa_id', empresaId).is('arquivado_em', null).order('id')),
      ])
      existentesRef.current = {
        cats: cs ?? [],
        prods: new Set((pr.data ?? []).map(p => norm(p.nome))),
        maxOrdem: Math.max(0, ...(pr.data ?? []).map(p => Number(p.ordem) || 0)),
      }
      const prontos = await Promise.all(arquivos.map(prepararArquivo))
      const { data, error } = await supabase.functions.invoke('importar-cardapio-foto', {
        body: { arquivos: prontos, categorias_existentes: (cs ?? []).map(c => c.nome) },
      })
      if (error) {
        let msg = error.message
        try { const corpo = await error.context?.json?.(); if (corpo?.error) msg = corpo.error } catch { /* sem corpo */ }
        throw new Error(msg)
      }
      if (!data?.ok) throw new Error(data?.error || 'Não consegui ler o cardápio.')
      setAvisos(data.avisos ?? [])
      setCats((data.categorias ?? []).map(c => ({
        nome: c.nome,
        produtos: c.produtos.map(p => {
          const jaExiste = existentesRef.current.prods.has(norm(p.nome))
          return { nome: p.nome, preco: brl(p.preco), descricao: p.descricao ?? '', incluir: !jaExiste, jaExiste }
        }),
      })))
      setStep('revisar')
    } catch (e) {
      setErro(e.message || 'Falha ao ler o cardápio.')
      setStep('upload')
    }
  }

  function setProd(ci, pi, patch) {
    setCats(cs => cs.map((c, i) => i !== ci ? c : { ...c, produtos: c.produtos.map((p, j) => j !== pi ? p : { ...p, ...patch }) }))
  }
  function setCatNome(ci, nome) { setCats(cs => cs.map((c, i) => i === ci ? { ...c, nome } : c)) }
  function tirarProd(ci, pi) {
    setCats(cs => cs.map((c, i) => i !== ci ? c : { ...c, produtos: c.produtos.filter((_, j) => j !== pi) }))
  }

  const total = cats.reduce((n, c) => n + c.produtos.filter(p => p.incluir && p.nome.trim()).length, 0)
  const semPreco = cats.reduce((n, c) => n + c.produtos.filter(p => p.incluir && !num(p.preco)).length, 0)

  async function importar() {
    setErro(null); setStep('salvando')
    try {
      const { cats: existentes } = existentesRef.current
      // Categoria que já existe (mesmo nome sem acento/maiúscula) usa o nome exato da loja.
      const porNome = new Map(existentes.map(c => [norm(c.nome), c.nome]))
      let ordem = Math.max(0, ...existentes.map(c => Number(c.ordem) || 0))
      // Produto também leva `ordem`, pra o cardápio sair na mesma sequência da foto.
      let ordemProd = existentesRef.current.maxOrdem
      const novasCats = []
      const linhas = []
      for (const c of cats) {
        const sel = c.produtos.filter(p => p.incluir && p.nome.trim())
        if (!sel.length) continue
        const nomeCat = (c.nome || 'Outros').trim()
        let nomeFinal = porNome.get(norm(nomeCat))
        if (!nomeFinal) {
          nomeFinal = nomeCat
          porNome.set(norm(nomeCat), nomeCat)
          novasCats.push({ empresa_id: empresaId, nome: nomeCat, ordem: ++ordem })
        }
        for (const p of sel) {
          linhas.push({
            empresa_id: empresaId,
            nome: p.nome.trim(),
            preco_venda: num(p.preco),
            categoria: nomeFinal,
            descricao: p.descricao?.trim() || null,
            controla_estoque: false,
            ordem: ++ordemProd,
          })
        }
      }
      if (novasCats.length) {
        const { error } = await supabase.from('categorias').insert(novasCats)
        if (error) throw error
      }
      for (let i = 0; i < linhas.length; i += 100) {
        const { error } = await supabase.from('produtos').insert(linhas.slice(i, i + 100))
        if (error) throw error
      }
      setResumo({ produtos: linhas.length, categorias: novasCats.length })
      setStep('pronto')
      onDone?.()
    } catch (e) {
      setErro('Não consegui gravar: ' + (e.message || e))
      setStep('revisar')
    }
  }

  return (
    <>
      <button type="button" className="btn btn-secondary" onClick={abrir}
        title="Tira foto do cardápio e a IA monta categorias, produtos e preços pra você conferir">
        📷 Importar cardápio por foto
      </button>

      {show && (
        <div className="modal-overlay" onClick={() => step !== 'lendo' && step !== 'salvando' && setShow(false)} style={{ zIndex: 1100 }}>
          <div className="modal modal-lg" onClick={(e) => e.stopPropagation()}
            style={{ maxWidth: 820, width: '100%', maxHeight: '90vh', overflowY: 'auto' }}>
            <h2>📷 Importar cardápio por foto</h2>
            {erro && <p className="error-text">{erro}</p>}

            {step === 'upload' && (
              <>
                <p style={{ fontSize: 13.5, color: 'var(--text-muted)' }}>
                  Tire foto do cardápio (papel, lousa, Instagram, PDF). Se ele tiver mais de uma página, mande todas de uma vez.
                  A IA monta as <strong>categorias, os produtos e os preços</strong>, e <strong>você confere antes de gravar</strong>.
                  Dica: foto de frente, bem iluminada, sem cortar as bordas.
                </p>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginTop: 12 }}>
                  <label className="btn btn-primary" style={{ cursor: 'pointer', textAlign: 'center' }}>
                    📷 Escolher fotos ou PDF
                    <input type="file" accept="image/*,application/pdf" multiple style={{ display: 'none' }}
                      onChange={e => { setArquivos(a => [...a, ...(e.target.files ?? [])].slice(0, 6)); e.target.value = '' }} />
                  </label>
                  <div style={{ padding: '14px', border: '1.5px dashed var(--border)', borderRadius: 10, textAlign: 'center', color: 'var(--text-muted)', fontSize: 13.5 }}>
                    …ou aperte <strong>Ctrl+V</strong> pra colar uma foto copiada.
                  </div>
                  {arquivos.length > 0 && (
                    <div style={{ display: 'grid', gap: 6 }}>
                      {arquivos.map((f, i) => (
                        <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
                          <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {f.type === 'application/pdf' ? '📄' : '🖼️'} {f.name || `foto ${i + 1}`}
                          </span>
                          <button type="button" className="btn btn-secondary" style={{ padding: '2px 8px' }}
                            onClick={() => setArquivos(a => a.filter((_, j) => j !== i))}>✕</button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
                <div className="modal-actions" style={{ marginTop: 14 }}>
                  <button type="button" className="btn btn-secondary" onClick={() => setShow(false)}>Cancelar</button>
                  <button type="button" className="btn btn-primary" disabled={!arquivos.length} onClick={ler}>
                    Ler cardápio ({arquivos.length})
                  </button>
                </div>
              </>
            )}

            {step === 'lendo' && (
              <div style={{ padding: '28px 0', textAlign: 'center' }}>
                <div style={{ fontSize: 30, marginBottom: 8 }}>🤖</div>
                <div style={{ fontWeight: 700 }}>Lendo o cardápio…</div>
                <div style={{ fontSize: 13, color: 'var(--text-muted)', marginTop: 4 }}>Pode levar até 1 minuto, se tiver muitas páginas.</div>
              </div>
            )}

            {step === 'revisar' && (
              <>
                <p style={{ fontSize: 13.5, color: 'var(--text-muted)' }}>
                  Confira nome, preço e categoria. <strong>Corrija o que estiver errado</strong>, desmarque ou tire (✕) o que não quer.
                  Produto que a loja <strong>já tem</strong> vem desmarcado, pra não duplicar.
                </p>
                {avisos.map((a, i) => (
                  <div key={i} style={{
                    margin: '6px 0', padding: '8px 10px', borderRadius: 8, fontSize: 13, fontWeight: 600,
                    background: 'rgba(217,119,6,.12)', color: '#b45309', border: '1px solid rgba(217,119,6,.4)',
                  }}>⚠️ {a}</div>
                ))}
                {cats.length === 0 ? (
                  <div className="empty-state">Não achei nenhum produto nessas fotos. Tente uma foto mais de perto e bem iluminada.</div>
                ) : cats.map((c, ci) => (
                  <div key={ci} style={{ marginTop: 14 }}>
                    <input value={c.nome} onChange={e => setCatNome(ci, e.target.value)}
                      style={{ fontWeight: 800, width: '100%', marginBottom: 6 }} aria-label="Nome da categoria" />
                    <div style={{ display: 'grid', gap: 6 }}>
                      {c.produtos.map((p, pi) => (
                        <div key={pi} style={{
                          display: 'flex', gap: 8, alignItems: 'center', opacity: p.incluir ? 1 : .5,
                          border: '1px solid var(--border)', borderRadius: 8, padding: '6px 8px',
                        }}>
                          <input type="checkbox" checked={p.incluir} style={{ width: 'auto' }}
                            onChange={e => setProd(ci, pi, { incluir: e.target.checked })} />
                          <div style={{ flex: 1, minWidth: 0 }}>
                            <input value={p.nome} onChange={e => setProd(ci, pi, { nome: e.target.value })} style={{ width: '100%' }} />
                            {p.jaExiste && <div style={{ fontSize: 11.5, color: '#b45309', marginTop: 2 }}>Já existe na loja</div>}
                          </div>
                          <input inputMode="decimal" value={p.preco} placeholder="0,00" aria-label="Preço"
                            onChange={e => setProd(ci, pi, { preco: e.target.value })}
                            style={{ width: 88, borderColor: p.incluir && !num(p.preco) ? '#dc2626' : undefined }} />
                          <button type="button" className="btn btn-secondary" style={{ padding: '2px 8px' }}
                            onClick={() => tirarProd(ci, pi)} title="Tirar da lista">✕</button>
                        </div>
                      ))}
                    </div>
                  </div>
                ))}
                {semPreco > 0 && (
                  <p style={{ fontSize: 13, color: '#dc2626', marginTop: 10 }}>
                    {semPreco} produto{semPreco > 1 ? 's' : ''} sem preço (campo vermelho). Dá pra importar assim e ajustar depois em Produtos.
                  </p>
                )}
                <div className="modal-actions" style={{ marginTop: 14 }}>
                  <button type="button" className="btn btn-secondary" onClick={() => setShow(false)}>Cancelar</button>
                  <button type="button" className="btn btn-primary" disabled={!total} onClick={importar}>
                    Importar {total} produto{total === 1 ? '' : 's'}
                  </button>
                </div>
              </>
            )}

            {step === 'salvando' && (
              <div style={{ padding: '28px 0', textAlign: 'center', fontWeight: 700 }}>Gravando os produtos…</div>
            )}

            {step === 'pronto' && (
              <>
                <div style={{ padding: '22px 0', textAlign: 'center' }}>
                  <div style={{ fontSize: 34 }}>✅</div>
                  <div style={{ fontWeight: 800, fontSize: 16, marginTop: 6 }}>
                    {resumo?.produtos} produto{resumo?.produtos === 1 ? '' : 's'} importado{resumo?.produtos === 1 ? '' : 's'}
                    {resumo?.categorias ? ` · ${resumo.categorias} categoria${resumo.categorias === 1 ? '' : 's'} nova${resumo.categorias === 1 ? '' : 's'}` : ''}
                  </div>
                  <div style={{ fontSize: 13, color: 'var(--text-muted)', marginTop: 6 }}>
                    Falta só a foto de cada produto (dá pra pôr em cada item) e os complementos, se tiver.
                  </div>
                </div>
                <div className="modal-actions">
                  <button type="button" className="btn btn-primary" onClick={() => setShow(false)}>Fechar</button>
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </>
  )
}
