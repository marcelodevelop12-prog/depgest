import { ipcMain } from 'electron'
import { getDb } from '../database'
import { dataLocal } from '../lib/datas'

export function registerFinanceiroHandlers() {
  ipcMain.handle('financeiro:list-contas', (_, filters: any = {}) => {
    const db = getDb()
    let sql = `
      SELECT fc.*, f.nome as fornecedor_nome, c.nome as cliente_nome
      FROM financeiro_contas fc
      LEFT JOIN fornecedores f ON f.id = fc.fornecedor_id
      LEFT JOIN clientes c ON c.id = fc.cliente_id
      WHERE 1=1
    `
    const params: any[] = []
    if (filters.tipo) { sql += ' AND fc.tipo = ?'; params.push(filters.tipo) }
    if (filters.pago !== undefined) { sql += ' AND fc.pago = ?'; params.push(filters.pago ? 1 : 0) }
    if (filters.vencimento_ate) { sql += ' AND fc.vencimento <= ?'; params.push(filters.vencimento_ate) }
    sql += ' ORDER BY fc.vencimento ASC NULLS LAST'
    return db.prepare(sql).all(...params)
  })

  ipcMain.handle('financeiro:create-conta', (_, data: any) => {
    const db = getDb()
    const result = db.prepare(`
      INSERT INTO financeiro_contas (tipo, descricao, valor, vencimento, categoria, fornecedor_id, cliente_id, observacoes)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(data.tipo, data.descricao, data.valor, data.vencimento || null,
      data.categoria || null, data.fornecedor_id || null, data.cliente_id || null, data.observacoes || null)
    return { id: result.lastInsertRowid }
  })

  ipcMain.handle('financeiro:pagar-conta', (_, id: number, data: any) => {
    const db = getDb()
    db.prepare(`
      UPDATE financeiro_contas SET pago = 1, data_pagamento = ?, valor_pago = ? WHERE id = ?
    `).run(data.data_pagamento || dataLocal(), data.valor_pago, id)
    return true
  })

  ipcMain.handle('financeiro:get-fluxo', (_, periodo: any) => {
    const db = getDb()
    const entradas = db.prepare(`
      WITH recebimentos AS (
        SELECT data_local(cm.created_at) as data, cm.valor
        FROM caixa_movimentacoes cm
        LEFT JOIN pedidos p ON p.id = cm.referencia_pedido_id
        WHERE cm.tipo = 'entrada' AND (p.status IS NULL OR p.status != 'cancelado' OR EXISTS (
          SELECT 1 FROM caixa_movimentacoes estorno
          WHERE estorno.referencia_pedido_id = p.id AND estorno.tipo = 'saida'
        ))
        UNION ALL
        SELECT date(data_pagamento), COALESCE(valor_pago, valor)
        FROM financeiro_contas
        WHERE tipo = 'receber' AND pago = 1
          AND NOT COALESCE(categoria = 'Fiado' AND descricao LIKE 'Fechamento fiado #% - %' AND observacoes LIKE 'Ciclo %', 0)
        UNION ALL
        SELECT data_local(created_at), valor
        FROM fiado_movimentacoes WHERE tipo = 'credito' AND referencia_pedido_id IS NULL
      )
      SELECT data, ROUND(SUM(valor), 2) as total FROM recebimentos
      WHERE data BETWEEN date(?) AND date(?)
      GROUP BY data ORDER BY data
    `).all(periodo.inicio, periodo.fim)

    const saidas = db.prepare(`
      WITH pagamentos AS (
        SELECT date(data_pagamento) as data, COALESCE(valor_pago, valor) as valor
        FROM financeiro_contas WHERE tipo = 'pagar' AND pago = 1
        UNION ALL
        SELECT data_local(created_at) as data, valor FROM caixa_movimentacoes
        WHERE tipo = 'saida' AND referencia_pedido_id IS NOT NULL
      )
      SELECT data, SUM(valor) as total FROM pagamentos
      WHERE data BETWEEN date(?) AND date(?)
      GROUP BY data ORDER BY data
    `).all(periodo.inicio, periodo.fim)

    const fiadoRecebido = db.prepare(`
      SELECT data_local(created_at) as data, SUM(valor) as total
      FROM fiado_movimentacoes
      WHERE tipo = 'credito' AND referencia_pedido_id IS NULL
        AND data_local(created_at) BETWEEN date(?) AND date(?)
      GROUP BY data ORDER BY data
    `).all(periodo.inicio, periodo.fim)

    const movimentacoes = db.prepare(`
      SELECT cm.id, cm.created_at, cm.tipo, cm.valor, cm.forma_pagamento, cm.descricao,
        p.id as pedido_id, p.numero as pedido_numero, p.forma_pagamento as forma_pedido
      FROM caixa_movimentacoes cm
      JOIN pedidos p ON p.id = cm.referencia_pedido_id
      WHERE cm.tipo IN ('entrada', 'saida') AND data_local(cm.created_at) BETWEEN date(?) AND date(?)
        AND (cm.tipo = 'saida' OR p.status != 'cancelado' OR EXISTS (
          SELECT 1 FROM caixa_movimentacoes estorno
          WHERE estorno.referencia_pedido_id = p.id AND estorno.tipo = 'saida'
        ))
      ORDER BY cm.created_at DESC, cm.id DESC
    `).all(periodo.inicio, periodo.fim)

    return { entradas, saidas, fiadoRecebido, movimentacoes }
  })

  ipcMain.handle('financeiro:get-dre', (_, periodo: any) => {
    const db = getDb()

    const receitas = db.prepare(`
      SELECT SUM(cm.valor) as total
      FROM caixa_movimentacoes cm
      LEFT JOIN pedidos p ON p.id = cm.referencia_pedido_id
      WHERE cm.tipo = 'entrada' AND data_local(cm.created_at) BETWEEN date(?) AND date(?)
        AND (p.status IS NULL OR p.status != 'cancelado')
    `).get(periodo.inicio, periodo.fim) as any

    const custos = db.prepare(`
      SELECT SUM(ic.total) as total
      FROM itens_compra ic
      JOIN compras c ON c.id = ic.compra_id
      WHERE c.status = 'recebida' AND date(c.data_compra) BETWEEN date(?) AND date(?)
    `).get(periodo.inicio, periodo.fim) as any

    const despesas = db.prepare(`
      SELECT SUM(valor_pago) as total FROM financeiro_contas
      WHERE tipo = 'pagar' AND pago = 1 AND date(data_pagamento) BETWEEN date(?) AND date(?)
    `).get(periodo.inicio, periodo.fim) as any

    const receitaBruta = receitas?.total || 0
    const cmv = custos?.total || 0
    const lucrobruto = receitaBruta - cmv
    const totalDespesas = despesas?.total || 0
    const lucroLiquido = lucrobruto - totalDespesas

    return { receitaBruta, cmv, lucrobruto, totalDespesas, lucroLiquido, margem: receitaBruta > 0 ? (lucroLiquido / receitaBruta) * 100 : 0 }
  })
}
