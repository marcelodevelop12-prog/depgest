import { create } from 'zustand'
import { aplicarDesconto, arredondarDinheiro, percentualDesconto } from '../../electron/lib/valores'

export interface ItemCarrinho {
  id: string
  produto_id: number
  produto_unidade_id: number
  nome: string
  tipo: string
  quantidade: number
  preco_unitario: number
  desconto: number
  total: number
}

interface PdvState {
  itens: ItemCarrinho[]
  cliente: any | null
  desconto_global: number
  observacao: string
  addItem: (item: Omit<ItemCarrinho, 'id' | 'total'>) => void
  removeItem: (id: string) => void
  updateQuantidade: (id: string, quantidade: number) => void
  updateDesconto: (id: string, desconto: number) => void
  setDescontoGlobal: (desconto: number) => void
  setCliente: (cliente: any | null) => void
  setObservacao: (obs: string) => void
  limpar: () => void
  subtotal: () => number
  total: () => number
}

export const usePdvStore = create<PdvState>((set, get) => ({
  itens: [],
  cliente: null,
  desconto_global: 0,
  observacao: '',

  addItem: (item) => {
    const existing = get().itens.find(
      i => i.produto_unidade_id === item.produto_unidade_id
    )
    if (existing) {
      set(s => ({
        itens: s.itens.map(i =>
          i.produto_unidade_id === item.produto_unidade_id
            ? { ...i, quantidade: i.quantidade + item.quantidade, total: aplicarDesconto((i.quantidade + item.quantidade) * i.preco_unitario, i.desconto) }
            : i
        )
      }))
    } else {
      const id = `${item.produto_unidade_id}-${Date.now()}`
      const desconto = percentualDesconto(item.desconto)
      const total = aplicarDesconto(item.quantidade * item.preco_unitario, desconto)
      set(s => ({ itens: [...s.itens, { ...item, id, desconto, total }] }))
    }
  },

  removeItem: (id) => set(s => ({ itens: s.itens.filter(i => i.id !== id) })),

  updateQuantidade: (id, quantidade) => {
    if (quantidade <= 0) {
      set(s => ({ itens: s.itens.filter(i => i.id !== id) }))
      return
    }
    set(s => ({
      itens: s.itens.map(i =>
        i.id === id ? { ...i, quantidade, total: aplicarDesconto(quantidade * i.preco_unitario, i.desconto) } : i
      )
    }))
  },

  updateDesconto: (id, desconto) => {
    const percentual = percentualDesconto(desconto)
    set(s => ({
      itens: s.itens.map(i =>
        i.id === id ? { ...i, desconto: percentual, total: aplicarDesconto(i.quantidade * i.preco_unitario, percentual) } : i
      )
    }))
  },

  setDescontoGlobal: (desconto) => set({ desconto_global: percentualDesconto(desconto) }),
  setCliente: (cliente) => set({ cliente }),
  setObservacao: (observacao) => set({ observacao }),

  limpar: () => set({ itens: [], cliente: null, desconto_global: 0, observacao: '' }),

  subtotal: () => arredondarDinheiro(get().itens.reduce((s, i) => s + i.total, 0)),
  total: () => aplicarDesconto(get().subtotal(), get().desconto_global),
}))
