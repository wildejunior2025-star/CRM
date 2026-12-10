import QRCode from 'npm:qrcode@1.5.4'

// Desenha o QR do "copia e cola" como PNG em base64 (sem o prefixo data:).
// O Mercado Pago já devolve a imagem pronta; o Itaú (padrão Bacen) só devolve
// o texto. A tela da mesa mostra `qr_base64`, então desenhamos aqui.
export async function qrPngBase64(texto: string): Promise<string> {
  const url: string = await QRCode.toDataURL(texto, { errorCorrectionLevel: 'M', margin: 1, width: 360 })
  return url.slice(url.indexOf(',') + 1)
}
