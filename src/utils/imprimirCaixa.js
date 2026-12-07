// Papel do caixa: relatório de fechamento e recibo de sangria (Agv Grill, 07/12/2026).
// Mesmo formato da conta do salão (linhas .row e divisória em tracinhos), que é o
// que o app Impressora FWC sabe transformar em texto na térmica.
import { imprimirHtml, aparelhoMovel } from './imprimirCupom'

function painelConfig() {
  try { return JSON.parse(localStorage.getItem('painelConfig') || '{}') } catch { return {} }
}

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))
export const reais = (v) => 'R$ ' + Number(v || 0).toFixed(2).replace('.', ',')
export const quando = (d) => new Date(d || Date.now()).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit' })

// blocos: [{ titulo?, linhas: [[rotulo, valor?]], forte? }]
export function montarPapelCaixaHtml({ loja, titulo, blocos = [], assinatura }) {
  const largura = painelConfig().larguraCupom === '58mm' ? '58mm' : '80mm'
  const fontePx = painelConfig().cupom?.fonte === 'grande' ? 15 : 12
  const tracos = '-'.repeat(largura === '58mm' ? 32 : 42)
  const linha = ([r, v], forte) => v == null
    ? `<div>${esc(r)}</div>`
    : `<div class="row${forte ? ' b' : ''}"><span>${esc(r)}</span> <span>${esc(v)}</span></div>`
  const corpo = blocos.filter(Boolean).filter(b => b.linhas?.length).map(b =>
    `<div class="hr">${tracos}</div>` +
    (b.titulo ? `<div class="b">${esc(b.titulo)}</div>` : '') +
    b.linhas.filter(Boolean).map(l => linha(l, b.forte)).join('')
  ).join('')
  return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(titulo)}</title>
<style>
  @page { size: ${largura} auto; margin: 0; }
  html, body { margin: 0; padding: 0; }
  body { width: ${largura}; padding: 4mm 3mm; font-family: 'Courier New', monospace; font-size: ${fontePx}px; line-height: 1.35; color: #000; }
  .center { text-align: center; } .b { font-weight: 700; }
  .hr { white-space: nowrap; overflow: hidden; margin: 3px 0; }
  .row { display: flex; justify-content: space-between; gap: 8px; }
</style></head><body>
  <div class="titulo-loja center b">${esc(loja || '')}</div>
  <div class="center b">${esc(titulo)}</div>
  ${corpo}
  ${assinatura ? `<div style="height:10mm"></div><div class="center">______________________________</div><div class="center">${esc(assinatura)}</div>` : ''}
  <div style="height:10mm"></div>
</body></html>`
}

// No celular não abre a janela de impressão do navegador: só sai pela térmica.
export function imprimirPapelCaixa(dados) {
  return imprimirHtml(montarPapelCaixaHtml(dados), null, { soFrente: true, soApp: aparelhoMovel() })
}
