import { ipcMain } from 'electron'
import { getDb } from '../database'
import { arredondarDinheiro } from '../lib/valores'

export function registerCaixaHandlers() {
  ipcMain.handle('caixa:get-sessao-ativa', () => {
    const db = getDb()
    const sessao = db.prepare("SELECT * FROM caixa_sessoes WHERE status = 'aberto' ORDER BY id DESC LIMIT 1").get() as any
    if (!sessao) return null

    const resumo = db.prepare(`
      SELECT forma_pagamento, SUM(valor) as total
      FROM caixa_movimentacoes
      WHERE sessao_id = ? AND tipo = 'entrada'
      GROUP BY forma_pagamento
    `).all(sessao.id)

    const sangrias = db.prepare(`
      SELECT SUM(valor) as total FROM caixa_movimentacoes
      WHERE sessao_id = ? AND tipo = 'sangria'
    `).get(sessao.id) as any

    const suprimentos = db.prepare(`
      SELECT SUM(valor) as total FROM caixa_movimentacoes
      WHERE sessao_id = ? AND tipo = 'suprimento'
    `).get(sessao.id) as any

    return {
      ...sessao,
      resumo_pagamentos: resumo,
      total_sangrias: sangrias?.total || 0,
      total_suprimentos: suprimentos?.total || 0,
    }
  })

  ipcMain.handle('caixa:abrir', (_, valorInicial: number) => {
    const db = getDb()
    const sessaoAtiva = db.prepare("SELECT id FROM caixa_sessoes WHERE status = 'aberto'").get()
    if (sessaoAtiva) return { ok: false, erro: 'Já existe um caixa aberto' }

    const result = db.prepare(`
      INSERT INTO caixa_sessoes (valor_inicial, abertura, status) VALUES (?, datetime('now'), 'aberto')
    `).run(valorInicial)

    return { ok: true, id: result.lastInsertRowid }
  })

  ipcMain.handle('caixa:fechar', (_, data: any) => {
    const db = getDb()
    const sessao = db.prepare("SELECT id FROM caixa_sessoes WHERE status = 'aberto' LIMIT 1").get() as any
    if (!sessao) return { ok: false, erro: 'Nenhum caixa aberto' }

    db.prepare(`
      UPDATE caixa_sessoes SET status = 'fechado', fechamento = datetime('now'), valor_final = ?, observacoes = ?
      WHERE id = ?
    `).run(data.valor_final ?? data.contagem_fisica ?? 0, data.observacoes || null, sessao.id)

    return { ok: true }
  })

  ipcMain.handle('caixa:movimentar', (_, data: any) => {
    const db = getDb()
    const sessao = db.prepare("SELECT id FROM caixa_sessoes WHERE status = 'aberto' LIMIT 1").get() as any
    if (!sessao) return { ok: false, erro: 'Nenhum caixa aberto' }

    db.prepare(`
      INSERT INTO caixa_movimentacoes (sessao_id, tipo, valor, descricao, forma_pagamento)
      VALUES (?, ?, ?, ?, ?)
    `).run(sessao.id, data.tipo, data.valor, data.descricao, data.forma_pagamento || null)

    return { ok: true }
  })

  ipcMain.handle('caixa:get-resumo', () => {
    const db = getDb()
    const sessao = db.prepare("SELECT * FROM caixa_sessoes WHERE status = 'aberto' LIMIT 1").get() as any
    if (!sessao) return null

    const entradas = db.prepare(`
      SELECT forma_pagamento, SUM(valor) as total
      FROM caixa_movimentacoes WHERE sessao_id = ? AND tipo = 'entrada'
      GROUP BY forma_pagamento
    `).all(sessao.id) as any[]

    const sangrias = db.prepare(`
      SELECT SUM(valor) as total FROM caixa_movimentacoes
      WHERE sessao_id = ? AND tipo = 'sangria'
    `).get(sessao.id) as any

    const suprimentos = db.prepare(`
      SELECT SUM(valor) as total FROM caixa_movimentacoes
      WHERE sessao_id = ? AND tipo = 'suprimento'
    `).get(sessao.id) as any

    const outrasSaidas = db.prepare(`
      SELECT SUM(valor) as total,
             SUM(CASE WHEN forma_pagamento = 'dinheiro' OR forma_pagamento IS NULL THEN valor ELSE 0 END) as dinheiro
      FROM caixa_movimentacoes
      WHERE sessao_id = ? AND tipo = 'saida'
    `).get(sessao.id) as any

    const porForma: Record<string, number> = { dinheiro: 0, pix: 0, debito: 0, credito: 0 }
    let totalEntradas = 0
    for (const e of entradas) {
      totalEntradas += e.total || 0
      if (e.forma_pagamento && porForma[e.forma_pagamento] !== undefined) {
        porForma[e.forma_pagamento] += e.total || 0
      }
    }

    const totalSangrias = sangrias?.total || 0
    const totalSuprimentos = suprimentos?.total || 0
    const totalOutrasSaidas = outrasSaidas?.total || 0

    return {
      sessao,
      ...porForma,
      entradas,
      total_entradas: totalEntradas,
      total_sangrias: totalSangrias,
      total_suprimentos: totalSuprimentos,
      total_saidas: totalSangrias + totalOutrasSaidas,
      saldo_esperado: arredondarDinheiro(sessao.valor_inicial + totalEntradas + totalSuprimentos - totalSangrias - totalOutrasSaidas),
      saldo_gaveta: arredondarDinheiro(sessao.valor_inicial + porForma.dinheiro + totalSuprimentos - totalSangrias - (outrasSaidas?.dinheiro || 0)),
    }
  })

  ipcMain.handle('caixa:get-historico', (_, filters: any = {}) => {
    const db = getDb()
    return db.prepare(`
      SELECT cs.*,
        (SELECT COALESCE(SUM(valor),0) FROM caixa_movimentacoes WHERE sessao_id = cs.id AND tipo = 'entrada') as total_entradas,
        (SELECT COALESCE(SUM(valor),0) FROM caixa_movimentacoes WHERE sessao_id = cs.id AND tipo = 'sangria') as total_sangrias
      FROM caixa_sessoes cs ORDER BY cs.abertura DESC LIMIT 30
    `).all()
  })

  ipcMain.handle('caixa:list-movimentacoes', (_, sessaoId?: number) => {
    const db = getDb()
    let id = sessaoId
    if (!id) {
      const sessao = db.prepare("SELECT id FROM caixa_sessoes WHERE status = 'aberto' ORDER BY id DESC LIMIT 1").get() as any
      id = sessao?.id
    }
    if (!id) return []
    return db.prepare(`
      SELECT cm.*, p.id as pedido_id, p.numero as pedido_numero, p.forma_pagamento as forma_pedido
      FROM caixa_movimentacoes cm
      LEFT JOIN pedidos p ON p.id = cm.referencia_pedido_id
      WHERE cm.sessao_id = ? ORDER BY cm.created_at DESC, cm.id DESC
    `).all(id)
  })
}
