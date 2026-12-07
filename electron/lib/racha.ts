export const MEIOS_RACHA = ['dinheiro', 'pix', 'debito', 'credito'] as const
export type MeioRacha = typeof MEIOS_RACHA[number]

export interface ParteRacha {
  meio: MeioRacha
  valor_centavos: number
  recebido_centavos: number
}

export function dividirCentavos(total: number, partes: number): number[] {
  if (!Number.isSafeInteger(total) || !Number.isInteger(partes) || partes < 2 || partes > total) return []
  const base = Math.floor(total / partes)
  const sobra = total % partes
  return Array.from({ length: partes }, (_, indice) => base + (indice < sobra ? 1 : 0))
}

export function validarRacha(partes: unknown, total: number): ParteRacha[] {
  if (!Array.isArray(partes) || partes.length < 2) throw new Error('Informe pelo menos duas partes.')
  const pagamentos = partes.map((parte: ParteRacha) => {
    if (!parte || !MEIOS_RACHA.includes(parte.meio) ||
        !Number.isSafeInteger(parte.valor_centavos) || parte.valor_centavos <= 0 ||
        !Number.isSafeInteger(parte.recebido_centavos) || parte.recebido_centavos < parte.valor_centavos ||
        (parte.meio !== 'dinheiro' && parte.recebido_centavos !== parte.valor_centavos)) {
      throw new Error('Confira os valores recebidos e os meios de pagamento.')
    }
    return { meio: parte.meio, valor_centavos: parte.valor_centavos, recebido_centavos: parte.recebido_centavos }
  })
  if (pagamentos.reduce((soma, parte) => soma + parte.valor_centavos, 0) !== total) {
    throw new Error('A soma das partes deve ser igual ao total da venda.')
  }
  if (!Number.isSafeInteger(total) ||
      !Number.isSafeInteger(pagamentos.reduce((soma, parte) => soma + parte.recebido_centavos, 0))) {
    throw new Error('O valor total ou recebido é inválido.')
  }
  return pagamentos
}
