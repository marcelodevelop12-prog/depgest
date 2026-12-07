import { useState } from 'react'
import { Link } from 'react-router-dom'
import { formatCurrency, formatDateTime, formaPagamentoLabel } from '../lib/utils'

export interface MovimentacaoCaixa {
  id: number
  tipo: 'entrada' | 'saida' | 'sangria' | 'suprimento'
  forma_pagamento: string | null
  valor: number
  descricao: string | null
  created_at: string
  pedido_id?: number | null
  pedido_numero?: string | null
  forma_pedido?: string | null
}

const TIPOS = { entrada: 'Entrada', saida: 'Saída', sangria: 'Sangria', suprimento: 'Suprimento' }
const POR_PAGINA = 25

export default function MovimentacoesCaixa({ movimentos }: { movimentos: MovimentacaoCaixa[] }) {
  const [pagina, setPagina] = useState(0)
  const paginas = Math.ceil(movimentos.length / POR_PAGINA)
  const atual = Math.min(pagina, paginas - 1)
  if (!movimentos.length) {
    return <p className="text-sm py-3" style={{ color: 'var(--text-secondary)' }}>Nenhuma movimentação encontrada.</p>
  }

  return (
    <>
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead><tr style={{ borderBottom: '1px solid var(--border)' }}>
            {['Data e hora', 'Venda', 'Tipo', 'Forma', 'Descrição', 'Valor'].map(titulo => (
              <th key={titulo} scope="col" className="pb-2 px-2 text-left font-semibold">{titulo}</th>
            ))}
          </tr></thead>
          <tbody>
            {movimentos.slice(atual * POR_PAGINA, (atual + 1) * POR_PAGINA).map(m => {
              const entrada = m.tipo === 'entrada' || m.tipo === 'suprimento'
              return (
                <tr key={m.id} style={{ borderBottom: '1px solid var(--border)' }}>
                  <td className="py-2 px-2 text-xs whitespace-nowrap">{formatDateTime(m.created_at)}</td>
                  <td className="py-2 px-2 text-xs whitespace-nowrap">
                    {m.pedido_id && m.pedido_numero ? (
                      <Link to={`/pedidos?pedido=${m.pedido_id}`} className="underline" style={{ color: '#F5A623' }}>
                        #{m.pedido_numero}
                      </Link>
                    ) : '—'}
                    {m.forma_pedido === 'racha' && <span className="ml-2">Racha</span>}
                  </td>
                  <td className="py-2 px-2 text-xs">{m.tipo === 'saida' && m.pedido_id ? 'Estorno' : TIPOS[m.tipo]}</td>
                  <td className="py-2 px-2 text-xs">{formaPagamentoLabel(m.forma_pagamento)}</td>
                  <td className="py-2 px-2 text-xs">{m.descricao || '—'}</td>
                  <td className="py-2 px-2 font-semibold whitespace-nowrap" style={{ color: entrada ? '#22C55E' : '#EF4444' }}>
                    {entrada ? '+' : '−'}{formatCurrency(m.valor)}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
      {paginas > 1 && (
        <div className="flex items-center justify-end gap-3 mt-3 text-xs">
          <button className="px-2 py-1 underline disabled:opacity-40" disabled={atual === 0} onClick={() => setPagina(atual - 1)}>Anterior</button>
          <span>Página {atual + 1} de {paginas}</span>
          <button className="px-2 py-1 underline disabled:opacity-40" disabled={atual + 1 === paginas} onClick={() => setPagina(atual + 1)}>Próxima</button>
        </div>
      )}
    </>
  )
}
