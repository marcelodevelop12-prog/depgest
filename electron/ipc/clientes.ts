import { ipcMain } from 'electron'
import { getDb } from '../database'
import { dataLocal } from '../lib/datas'
import { arredondarDinheiro } from '../lib/valores'

export function registerClienteHandlers() {
  ipcMain.handle('clientes:list', (_, filters: any = {}) => {
    const db = getDb()
    let sql = `
      SELECT c.*,
        COALESCE((SELECT SUM(p.total) FROM pedidos p
                  WHERE p.cliente_id = c.id AND p.status != 'cancelado'), 0) as total_compras
      FROM clientes c WHERE 1=1`
    const params: any[] = []

    const busca = typeof filters.busca === 'string' ? filters.busca.trim() : ''
    if (busca) {
      const digitos = /^[\d\s().+/-]+$/.test(busca) ? busca.replace(/\D/g, '') : ''
      sql += " AND (nome LIKE ? ESCAPE '!'"
      params.push(`%${busca.replace(/[!%_]/g, '!$&')}%`)
      if (digitos) {
        sql += ' OR somente_digitos(cpf) LIKE ? OR somente_digitos(telefone) LIKE ?'
        params.push(`%${digitos}%`, `%${digitos}%`)
      }
      sql += ')'
    }
    if (filters.com_fiado) {
      sql += ' AND saldo_fiado > 0'
    }
    if (filters.ativo !== undefined) {
      sql += ' AND ativo = ?'
      params.push(filters.ativo ? 1 : 0)
    }

    sql += ' ORDER BY nome'
    return db.prepare(sql).all(...params)
  })

  ipcMain.handle('clientes:get', (_, id: number) => {
    const db = getDb()
    const cliente = db.prepare('SELECT * FROM clientes WHERE id = ?').get(id)
    const totalCompras = db.prepare(`
      SELECT COUNT(*) as total, SUM(total) as valor
      FROM pedidos WHERE cliente_id = ? AND status != 'cancelado'
    `).get(id) as any
    return { ...cliente as any, total_compras: totalCompras?.total, valor_total_compras: totalCompras?.valor }
  })

  ipcMain.handle('clientes:create', (_, data: any) => {
    const db = getDb()
    const result = db.prepare(`
      INSERT INTO clientes (nome, cpf, telefone, endereco, bairro, cidade, limite_fiado, observacoes)
      VALUES (@nome, @cpf, @telefone, @endereco, @bairro, @cidade, @limite_fiado, @observacoes)
    `).run({
      nome: data.nome, cpf: data.cpf || null, telefone: data.telefone || null,
      endereco: data.endereco || null, bairro: data.bairro || null, cidade: data.cidade || null,
      limite_fiado: data.limite_fiado || 0, observacoes: data.observacoes || null
    })
    return { id: result.lastInsertRowid }
  })

  ipcMain.handle('clientes:update', (_, id: number, data: any) => {
    const db = getDb()
    db.prepare(`
      UPDATE clientes SET nome=@nome, cpf=@cpf, telefone=@telefone, endereco=@endereco,
        bairro=@bairro, cidade=@cidade, limite_fiado=@limite_fiado, observacoes=@observacoes,
        ativo=@ativo, updated_at=datetime('now')
      WHERE id=@id
    `).run({ ...data, id, ativo: data.ativo !== false ? 1 : 0 })
    return true
  })

  ipcMain.handle('clientes:delete', (_, id: number) => {
    const db = getDb()
    db.prepare('UPDATE clientes SET ativo = 0 WHERE id = ?').run(id)
    return true
  })

  ipcMain.handle('clientes:get-fiado', (_, clienteId: number) => {
    const db = getDb()
    const cliente = db.prepare('SELECT saldo_fiado, limite_fiado FROM clientes WHERE id = ?').get(clienteId) as any
    // Apenas a "página atual" do caderno: movimentações ainda não fechadas em um ciclo
    const movimentacoes = db.prepare(`
      SELECT fm.*, p.numero as pedido_numero
      FROM fiado_movimentacoes fm
      LEFT JOIN pedidos p ON p.id = fm.referencia_pedido_id
      WHERE fm.cliente_id = ? AND fm.ciclo_id IS NULL
      ORDER BY fm.created_at DESC
      LIMIT 50
    `).all(clienteId)
    return { saldo: cliente?.saldo_fiado || 0, limite: cliente?.limite_fiado || 0, movimentacoes }
  })

  // Fecha o ciclo atual ("vira a página do caderno"): arquiva as movimentações abertas,
  // registra a receita recebida no Financeiro e abre uma página nova (transportando saldo se houver).
  ipcMain.handle('clientes:fechar-ciclo', (_, data: any) => {
    const db = getDb()
    const clienteId = data.cliente_id

    const movs = db.prepare(`
      SELECT * FROM fiado_movimentacoes
      WHERE cliente_id = ? AND ciclo_id IS NULL
      ORDER BY created_at ASC, id ASC
    `).all(clienteId) as any[]

    if (movs.length === 0) throw new Error('Não há movimentações para fechar')

    const totalDebitos = movs.filter(m => m.tipo === 'debito').reduce((s, m) => s + m.valor, 0)
    const totalRecebido = movs.filter(m => m.tipo === 'credito' && m.referencia_pedido_id == null)
      .reduce((s, m) => s + m.valor, 0)
    const saldoInicial = movs[0].saldo_anterior ?? 0
    const saldoFinal = arredondarDinheiro(movs[movs.length - 1].saldo_posterior ?? 0)

    const cliente = db.prepare('SELECT nome FROM clientes WHERE id = ?').get(clienteId) as any
    const ultimo = db.prepare('SELECT MAX(numero) as n FROM fiado_ciclos WHERE cliente_id = ?').get(clienteId) as any
    const numero = (ultimo?.n || 0) + 1

    // Fechar = o cliente acertou a conta. O total recebido inclui o acerto final (saldo que faltava).
    const creditosTotais = arredondarDinheiro(totalRecebido + Math.max(0, saldoFinal))

    const tx = db.transaction(() => {
      // Se ainda havia saldo devedor, registra o acerto final que quita a conta
      if (saldoFinal > 0) {
        db.prepare(`
          INSERT INTO fiado_movimentacoes
            (cliente_id, tipo, valor, saldo_anterior, saldo_posterior, descricao, ciclo_id)
          VALUES (?, 'credito', ?, ?, 0, 'Acerto da conta no fechamento', NULL)
        `).run(clienteId, saldoFinal, saldoFinal)
      }

      const result = db.prepare(`
        INSERT INTO fiado_ciclos
          (cliente_id, numero, status, saldo_inicial, total_debitos, total_creditos, saldo_final, aberto_em, fechado_em, observacao)
        VALUES (?, ?, 'fechado', ?, ?, ?, 0, ?, datetime('now'), ?)
      `).run(clienteId, numero, saldoInicial, totalDebitos, creditosTotais, movs[0].created_at || null, data.observacao || null)
      const cicloId = result.lastInsertRowid

      // arquiva todas as movimentações (inclusive o acerto final) nesse ciclo
      db.prepare('UPDATE fiado_movimentacoes SET ciclo_id = ? WHERE cliente_id = ? AND ciclo_id IS NULL').run(cicloId, clienteId)

      // lança no financeiro o total recebido neste ciclo (receita já paga)
      if (creditosTotais > 0) {
        const hoje = dataLocal()
        db.prepare(`
          INSERT INTO financeiro_contas
            (tipo, descricao, valor, vencimento, pago, data_pagamento, valor_pago, categoria, cliente_id, observacoes)
          VALUES ('receber', ?, ?, ?, 1, ?, ?, 'Fiado', ?, ?)
        `).run(
          `Fechamento fiado #${numero} - ${cliente?.nome || 'Cliente'}`,
          creditosTotais, hoje, hoje, creditosTotais, clienteId, `Ciclo ${numero} (compras ${totalDebitos.toFixed(2)})`
        )
      }

      // conta quitada: nova página começa do zero
      db.prepare('UPDATE clientes SET saldo_fiado = 0 WHERE id = ?').run(clienteId)
    })
    tx()
    return { numero, total_debitos: totalDebitos, total_creditos: creditosTotais, saldo_final: 0 }
  })

  ipcMain.handle('clientes:list-ciclos', (_, clienteId: number) => {
    const db = getDb()
    return db.prepare('SELECT * FROM fiado_ciclos WHERE cliente_id = ? ORDER BY numero DESC').all(clienteId)
  })

  ipcMain.handle('clientes:ciclo-movimentacoes', (_, cicloId: number) => {
    const db = getDb()
    return db.prepare(`
      SELECT fm.*, p.numero as pedido_numero
      FROM fiado_movimentacoes fm
      LEFT JOIN pedidos p ON p.id = fm.referencia_pedido_id
      WHERE fm.ciclo_id = ?
      ORDER BY fm.created_at ASC, fm.id ASC
    `).all(cicloId)
  })

  ipcMain.handle('clientes:lancar-fiado', (_, data: any) => {
    const db = getDb()
    const cliente = db.prepare('SELECT saldo_fiado FROM clientes WHERE id = ?').get(data.cliente_id) as any
    const saldoAnterior = cliente?.saldo_fiado || 0
    const saldoPosterior = arredondarDinheiro(saldoAnterior + data.valor)

    const tx = db.transaction(() => {
      db.prepare(`
        INSERT INTO fiado_movimentacoes (cliente_id, tipo, valor, saldo_anterior, saldo_posterior, descricao, referencia_pedido_id)
        VALUES (?, 'debito', ?, ?, ?, ?, ?)
      `).run(data.cliente_id, data.valor, saldoAnterior, saldoPosterior, data.descricao || 'Compra fiado', data.pedido_id || null)

      db.prepare('UPDATE clientes SET saldo_fiado = ? WHERE id = ?').run(saldoPosterior, data.cliente_id)
    })
    tx()
    return { saldo: saldoPosterior }
  })

  ipcMain.handle('clientes:pagar-fiado', (_, data: { cliente_id: number; valor: number; pagamento_id: string }) => {
    const db = getDb()
    const { cliente_id, pagamento_id, valor } = data
    if (typeof pagamento_id !== 'string' || !pagamento_id.trim() || pagamento_id.length > 64) {
      throw new Error('Identificador do pagamento inválido.')
    }
    const centavos = Math.round(valor * 100)
    if (!Number.isFinite(valor) || !Number.isSafeInteger(centavos) || centavos <= 0 ||
        Math.abs(valor - centavos / 100) > 1e-9) {
      throw new Error('Informe um valor positivo com até duas casas decimais.')
    }

    const tx = db.transaction(() => {
      const anterior = db.prepare('SELECT cliente_id, valor, saldo_posterior FROM fiado_movimentacoes WHERE pagamento_id = ?')
        .get(pagamento_id) as { cliente_id: number; valor: number; saldo_posterior: number } | undefined
      if (anterior) {
        if (anterior.cliente_id !== cliente_id || anterior.valor !== centavos / 100) {
          throw new Error('Este pagamento já foi registrado com outros dados.')
        }
        return { saldo: anterior.saldo_posterior }
      }

      const cliente = db.prepare('SELECT saldo_fiado FROM clientes WHERE id = ?')
        .get(cliente_id) as { saldo_fiado: number } | undefined
      if (!cliente) throw new Error('Cliente não encontrado.')
      const saldoAnterior = Math.round(cliente.saldo_fiado * 100)
      if (centavos > saldoAnterior) throw new Error('O valor excede o saldo em aberto.')
      const saldoPosterior = (saldoAnterior - centavos) / 100

      db.prepare(`
        INSERT INTO fiado_movimentacoes (cliente_id, tipo, valor, saldo_anterior, saldo_posterior, descricao, pagamento_id)
        VALUES (?, 'credito', ?, ?, ?, 'Pagamento fiado', ?)
      `).run(cliente_id, centavos / 100, saldoAnterior / 100, saldoPosterior, pagamento_id)

      db.prepare('UPDATE clientes SET saldo_fiado = ? WHERE id = ?').run(saldoPosterior, cliente_id)
      return { saldo: saldoPosterior }
    })
    return tx.immediate()
  })

  ipcMain.handle('clientes:extrato', (_, clienteId: number, periodo: any = {}) => {
    const db = getDb()
    let sql = `
      SELECT fm.*, p.numero as pedido_numero
      FROM fiado_movimentacoes fm
      LEFT JOIN pedidos p ON p.id = fm.referencia_pedido_id
      WHERE fm.cliente_id = ?
    `
    const params: any[] = [clienteId]
    if (periodo.inicio) { sql += ' AND date(fm.created_at) >= date(?)'; params.push(periodo.inicio) }
    if (periodo.fim) { sql += ' AND date(fm.created_at) <= date(?)'; params.push(periodo.fim) }
    sql += ' ORDER BY fm.created_at DESC'
    return db.prepare(sql).all(...params)
  })
}
