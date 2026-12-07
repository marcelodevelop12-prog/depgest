export function arredondarDinheiro(valor: number): number {
  return Math.round((valor + Number.EPSILON) * 100) / 100
}

export function percentualDesconto(valor: number): number {
  return Number.isFinite(valor) ? Math.min(100, Math.max(0, valor)) : 0
}

export function aplicarDesconto(valor: number, percentual: number): number {
  return arredondarDinheiro(valor * (100 - percentualDesconto(percentual)) / 100)
}
