import { ipcMain } from 'electron'
import { getDb } from '../database'
import { aplicarDesconto, arredondarDinheiro, percentualDesconto } from '../lib/valores'
import { validarRacha, type ParteRacha } from '../lib/racha'
import crypto from 'crypto'
import { supabaseAdmin as supabase, supabase as supabaseAnon } from '../lib/supabase'

function gerarNumero(): string {
  const db = getDb()
  const row = db.prepare("SELECT valor FROM configuracoes WHERE chave = 'pedido_numero_seq'").get() as any
  const seq = parseInt(row?.valor || '1')
  db.prepare("INSERT OR REPLACE INTO configuracoes (chave, valor) VALUES ('pedido_numero_seq', ?)").run(String(seq + 1))
  return String(seq).padStart(6, '0')
}

function gerarToken(): string {
  return crypto.randomBytes(8).toString('hex').toUpperCase()
}

function pagamentosPedido(db: ReturnType<typeof getDb>, pedidoId: number) {
  return db.prepare('SELECT id, meio, valor_centavos, recebido_centavos FROM pedido_pagamentos WHERE pedido_id = ? ORDER BY id')
    .all(pedidoId) as (ParteRacha & { id: number })[]
}

// Preço de venda oficial do catálogo — nunca confiar no preço que vem do renderer,
// que pode ser chamado direto via IPC (DevTools) ignorando a UI.
function precoOficialUnidade(db: any, produtoId: number, produtoUnidadeId?: number | null): number {
  if (produtoUnidadeId) {
    const row = db.prepare(
      'SELECT preco_venda FROM produto_unidades WHERE id = ? AND produto_id = ? AND ativo = 1'
    ).get(produtoUnidadeId, produtoId) as any
    if (row) return row.preco_venda
  }
  const row = db.prepare(`
    SELECT preco_venda FROM produto_unidades
    WHERE produto_id = ? AND ativo = 1
    ORDER BY CASE WHEN tipo = 'unidade' THEN 0 ELSE 1 END, id
    LIMIT 1
  `).get(produtoId) as any
  return row?.preco_venda ?? 0
}

// Recalcula preco_unitario/total de cada item a partir do preço oficial do catálogo —
// nunca confia no preço enviado pelo renderer. Itens sem produto_id (avulsos) mantêm
// o preço informado, pois não existe preço de catálogo para comparar.
function resolverItensComPreco(db: any, itens: any[]): any[] {
  return itens.map((item: any) => {
    if (!item.produto_id) return item
    const precoOficial = precoOficialUnidade(db, item.produto_id, item.produto_unidade_id)
    const desconto = percentualDesconto(Number(item.desconto ?? 0))
    return {
      ...item,
      preco_unitario: precoOficial,
      desconto,
      total: aplicarDesconto(precoOficial * item.quantidade, desconto),
    }
  })
}

// Insere a saída de estoque de um item, verificando saldo disponível antes.
// Lança erro (aborta a transação) se o saldo ficaria negativo.
function baixarEstoqueItem(db: any, item: any, pedidoId: number, motivo: string) {
  if (!item.produto_id) return
  const unidade = item.produto_unidade_id ? db.prepare(
    'SELECT quantidade_base FROM produto_unidades WHERE id = ? AND produto_id = ?'
  ).get(item.produto_unidade_id, item.produto_id) as { quantidade_base: number | null } | undefined : undefined
  const quantidadeBase = unidade?.quantidade_base ?? 1
  if (!Number.isFinite(quantidadeBase) || quantidadeBase <= 0) {
    throw new Error('A apresentação selecionada tem uma quantidade base inválida.')
  }
  const quantidadeEstoque = item.quantidade * quantidadeBase
  const saldoRow = db.prepare(`
    SELECT COALESCE(SUM(CASE WHEN tipo='entrada' THEN quantidade ELSE -quantidade END), 0) as s
    FROM estoque_movimentacoes WHERE produto_id = ?
  `).get(item.produto_id) as any
  const saldoAtual = saldoRow?.s ?? 0
  if (saldoAtual - quantidadeEstoque < 0) {
    throw new Error(`Estoque insuficiente para "${item.nome}". Saldo atual: ${saldoAtual}, quantidade necessária: ${quantidadeEstoque}`)
  }
  db.prepare(`
    INSERT INTO estoque_movimentacoes (produto_id, produto_unidade_id, tipo, quantidade, saldo_anterior, saldo_posterior, motivo, referencia_tipo, referencia_id)
    VALUES (?, ?, 'saida', ?, ?, ?, ?, 'pedido', ?)
  `).run(item.produto_id, item.produto_unidade_id || null, quantidadeEstoque,
    saldoAtual, saldoAtual - quantidadeEstoque, motivo, pedidoId)
}

// Reverte por completo o efeito financeiro de um pedido (estoque + fiado + caixa).
// Idempotente: se o pedido já estiver cancelado, não faz nada (evita estorno em duplicidade).
function estornarPedido(db: any, pedidoId: number, motivo: string) {
  const pedido = db.prepare('SELECT * FROM pedidos WHERE id = ?').get(pedidoId) as any
  if (!pedido) throw new Error('Pedido não encontrado')
  if (pedido.status === 'cancelado') return

  // A saída registrada preserva a quantidade real, mesmo se o cadastro mudar depois da venda.
  const saidas = db.prepare(
    "SELECT produto_id, produto_unidade_id, quantidade FROM estoque_movimentacoes WHERE tipo = 'saida' AND referencia_tipo = 'pedido' AND referencia_id = ?"
  ).all(pedidoId) as { produto_id: number; produto_unidade_id: number | null; quantidade: number }[]
  for (const saida of saidas) {
    const saldo = db.prepare("SELECT COALESCE(SUM(CASE WHEN tipo = 'entrada' THEN quantidade ELSE -quantidade END), 0) FROM estoque_movimentacoes WHERE produto_id = ?")
      .pluck().get(saida.produto_id) as number
    db.prepare(
      "INSERT INTO estoque_movimentacoes (produto_id, produto_unidade_id, tipo, quantidade, saldo_anterior, saldo_posterior, motivo, referencia_tipo, referencia_id) VALUES (?, ?, 'entrada', ?, ?, ?, ?, 'pedido_cancelamento', ?)"
    ).run(saida.produto_id, saida.produto_unidade_id, saida.quantidade, saldo, saldo + saida.quantidade, 'Estorno - pedido cancelado', pedidoId)
  }

  if (pedido.forma_pagamento === 'fiado' && pedido.cliente_id) {
    const cliente = db.prepare('SELECT saldo_fiado FROM clientes WHERE id = ?').get(pedido.cliente_id) as any
    const saldoAnt = cliente?.saldo_fiado || 0
    const saldoPost = arredondarDinheiro(saldoAnt - pedido.total)
    db.prepare(`
      INSERT INTO fiado_movimentacoes (cliente_id, tipo, valor, saldo_anterior, saldo_posterior, descricao, referencia_pedido_id)
      VALUES (?, 'credito', ?, ?, ?, 'Estorno - pedido cancelado', ?)
    `).run(pedido.cliente_id, pedido.total, saldoAnt, saldoPost, pedidoId)
    db.prepare('UPDATE clientes SET saldo_fiado = ? WHERE id = ?').run(saldoPost, pedido.cliente_id)
  }

  const caixaEntradas = db.prepare(`
    SELECT * FROM caixa_movimentacoes WHERE referencia_pedido_id = ? AND tipo = 'entrada' ORDER BY id
  `).all(pedidoId) as any[]
  if (caixaEntradas.length > 0) {
    const sessaoAberta = db.prepare("SELECT id FROM caixa_sessoes WHERE status = 'aberto' LIMIT 1").get() as any
    if (!sessaoAberta && caixaEntradas.some(entrada => entrada.pagamento_pedido_id && entrada.forma_pagamento === 'dinheiro')) {
      throw new Error('Abra o caixa para registrar a devolução em dinheiro deste racha.')
    }
    const registrarEstorno = db.prepare(`
      INSERT INTO caixa_movimentacoes (sessao_id, tipo, valor, descricao, forma_pagamento, referencia_pedido_id, pagamento_pedido_id)
      VALUES (?, 'saida', ?, ?, ?, ?, ?)
    `)
    for (const entrada of caixaEntradas) {
      const descricao = entrada.pagamento_pedido_id
        ? `Estorno · ${entrada.descricao}`
        : `Estorno cancelamento pedido #${pedido.numero}`
      registrarEstorno.run(sessaoAberta?.id ?? entrada.sessao_id, entrada.valor,
        descricao, entrada.forma_pagamento, pedidoId, entrada.pagamento_pedido_id)
    }
  }

  db.prepare(`UPDATE pedidos SET status = 'cancelado', motivo_cancelamento = ?, updated_at = datetime('now') WHERE id = ?`)
    .run(motivo || null, pedidoId)
}

async function syncPedidoSupabase(pedidoId: number, reenvioOnline = false) {
  const db = getDb()
  const licenca = db.prepare('SELECT * FROM licenca LIMIT 1').get() as any
  if (!licenca?.supabase_loja_id) return

  const pedido = db.prepare('SELECT * FROM pedidos WHERE id = ?').get(pedidoId) as any
  const itens = db.prepare('SELECT * FROM itens_pedido WHERE pedido_id = ?').all(pedidoId) as any[]

  const itensResumo = itens.map(i => ({ nome: i.nome, quantidade: i.quantidade, total: i.total }))

  const payload = {
    token: pedido.token_rastreio,
    loja_id: licenca.supabase_loja_id,
    pedido_local_id: pedidoId,
    cliente_nome: pedido.cliente_nome || 'Cliente',
    cliente_telefone: pedido.cliente_telefone || '',
    itens_resumo: itensResumo,
    total: pedido.total,
    status: pedido.status,
    motoboy_nome: null as string | null,
    origem: pedido.origem,
    observacao: pedido.observacao || '',
    motivo_cancelamento: pedido.motivo_cancelamento || null,
  }

  if (pedido.motoboy_id) {
    const motoboy = db.prepare('SELECT nome FROM motoboys WHERE id = ?').get(pedido.motoboy_id) as any
    payload.motoboy_nome = motoboy?.nome || null
  }

  const resultado = await supabase.from('pedidos_rastreio').upsert(payload, { onConflict: 'token' })
  if (!reenvioOnline || !resultado?.error) {
    db.prepare('UPDATE pedidos SET supabase_synced = 1 WHERE id = ?').run(pedidoId)
  }
  return resultado?.error
}

async function sincronizarAceiteOnline(pedidoOnlineId: string, pedidoId: number, reenvio = false) {
  const envios = await Promise.allSettled([
    (async () => {
      const licenca = getDb().prepare('SELECT chave, supabase_loja_id FROM licenca WHERE ativa = 1 LIMIT 1').get() as
        { chave: string; supabase_loja_id: string | null } | undefined
      if (!licenca?.chave || !licenca.supabase_loja_id) throw new Error('Loja sem licença ativa vinculada.')
      const { data, error } = await supabaseAnon.functions.invoke('sincronizar-pedido-online', {
        body: { chave: licenca.chave, lojaId: licenca.supabase_loja_id, pedidoOnlineId },
      })
      if (error) throw error
      if (data?.sincronizado !== true) throw new Error('O servidor não confirmou a sincronização do pedido.')
    })(),
    (async () => {
      const erro = await syncPedidoSupabase(pedidoId, reenvio)
      if (erro) throw erro
    })(),
  ])
  const tabelas = ['pedidos_online', 'pedidos_rastreio']
  envios.forEach((envio, i) => {
    if (envio.status === 'rejected') {
      console.error('[aceitar-online] erro ao sincronizar', tabelas[i], pedidoOnlineId, envio.reason?.message ?? envio.reason)
    }
  })
  return envios[0].status === 'fulfilled'
}

export function registerPedidoHandlers() {
  const aceitesOnlineEmAndamento = new Set<string>()
  const totalAceitesPorPedido = new Map<string, number>()

  ipcMain.handle('pedidos:list', (_, filters: any = {}) => {
    const db = getDb()
    let sql = `
      SELECT p.*, c.nome as cliente_nome_cadastro, m.nome as motoboy_nome,
        json_group_array(json_object('nome', ip.nome, 'quantidade', ip.quantidade, 'preco_unitario', ip.preco_unitario)) as itens
      FROM pedidos p
      LEFT JOIN clientes c ON c.id = p.cliente_id
      LEFT JOIN motoboys m ON m.id = p.motoboy_id
      LEFT JOIN itens_pedido ip ON ip.pedido_id = p.id
      WHERE 1=1
    `
    const params: any[] = []

    if (filters.status && filters.status !== 'todos') {
      sql += ' AND p.status = ?'
      params.push(filters.status)
    }
    if (filters.data) {
      sql += ' AND data_local(p.created_at) = ?'
      params.push(filters.data)
    }
    if (filters.origem) {
      sql += ' AND p.origem = ?'
      params.push(filters.origem)
    }

    sql += ' GROUP BY p.id ORDER BY p.created_at DESC'
    if (Number.isSafeInteger(filters.limit) && filters.limit > 0) {
      sql += ' LIMIT ?'
      params.push(filters.limit)
    }

    return db.prepare(sql).all(...params)
  })

  ipcMain.handle('pedidos:get', (_, id: number) => {
    const db = getDb()
    const pedido = db.prepare('SELECT * FROM pedidos WHERE id = ?').get(id)
    if (!pedido) return null
    const itens = db.prepare('SELECT ip.*, pu.tipo FROM itens_pedido ip LEFT JOIN produto_unidades pu ON pu.id = ip.produto_unidade_id WHERE ip.pedido_id = ?').all(id)
    return { ...pedido as any, itens, pagamentos: pagamentosPedido(db, id) }
  })

  ipcMain.handle('pedidos:create', async (_, data: any) => {
    const db = getDb()
    const token = gerarToken()

    const origem = data.origem || 'balcao'
    const racha = data.pagamentos !== undefined || data.forma_pagamento === 'racha'
    if (racha && (origem !== 'balcao' || data.forma_pagamento !== 'racha' ||
        typeof data.operacao_racha !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(data.operacao_racha) ||
        data.forma_pagamento2 || data.valor_pago2 != null)) {
      throw new Error('Dados de pagamento do racha inválidos.')
    }
    const dadosRachaHash = racha ? crypto.createHash('sha256').update(JSON.stringify(data)).digest('hex') : null
    // Venda de balcão já está concluída no momento do pagamento — não entra na
    // esteira de delivery (novo → separando → a_caminho → entregue). Só pedidos
    // online seguem o fluxo de entrega.
    const statusInicial = origem === 'balcao' ? 'entregue' : 'novo'

    const tx = db.transaction(() => {
      if (racha) {
        const anterior = db.prepare('SELECT * FROM pedidos WHERE operacao_racha = ?').get(data.operacao_racha) as any
        if (anterior) {
          if (anterior.dados_racha_hash !== dadosRachaHash || anterior.status === 'cancelado') {
            throw new Error('Esta confirmação já pertence a outra venda ou foi cancelada.')
          }
          const { id, numero, token_rastreio, subtotal, desconto, total, troco, forma_pagamento,
            forma_pagamento2, valor_pago, valor_pago2 } = anterior
          const itens = db.prepare('SELECT * FROM itens_pedido WHERE pedido_id = ? ORDER BY id').all(id)
          return { id, numero, token: token_rastreio, itens, subtotal, desconto, total, troco, forma_pagamento,
            forma_pagamento2, valor_pago, valor_pago2, pagamentos: pagamentosPedido(db, id) }
        }
      }
      // Preço vem do catálogo, nunca do renderer — quantidade/desconto seguem sendo
      // decisão do operador no caixa.
      const itensResolvidos = resolverItensComPreco(db, data.itens)
      const subtotal = arredondarDinheiro(itensResolvidos.reduce((s: number, i: any) => s + i.total, 0))
      const desconto = percentualDesconto(Number(data.desconto ?? 0))
      const taxaEntrega = data.taxa_entrega || 0
      const total = arredondarDinheiro(aplicarDesconto(subtotal, desconto) + taxaEntrega)
      if (data.total !== undefined && arredondarDinheiro(Number(data.total)) !== total) {
        throw new Error('O preço do catálogo mudou. Confira os itens no PDV antes de confirmar a venda.')
      }
      const pagamentos = racha ? validarRacha(data.pagamentos, Math.round(total * 100)) : []
      const sessao = db.prepare("SELECT id FROM caixa_sessoes WHERE status = 'aberto' ORDER BY id DESC LIMIT 1").get() as { id: number } | undefined
      if (racha && !sessao) throw new Error('Abra o caixa antes de confirmar o racha.')
      const valorPago = racha ? pagamentos.reduce((soma, parte) => soma + parte.recebido_centavos, 0) / 100
        : arredondarDinheiro(Number(data.valor_pago ?? total))
      const valorPago2 = data.forma_pagamento2 ? arredondarDinheiro(Number(data.valor_pago2 ?? 0)) : null
      if (!Number.isFinite(valorPago) || valorPago < 0 ||
          (valorPago2 !== null && (!Number.isFinite(valorPago2) || valorPago2 < 0))) {
        throw new Error('Valor recebido inválido.')
      }
      const valorRecebido = arredondarDinheiro(valorPago + (valorPago2 ?? 0))
      if (data.forma_pagamento !== 'fiado' && valorRecebido < total) {
        throw new Error('O valor recebido é menor que o total da venda.')
      }
      const troco = racha ? pagamentos.reduce((soma, parte) => soma + parte.recebido_centavos - parte.valor_centavos, 0) / 100
        : data.forma_pagamento === 'dinheiro' ? arredondarDinheiro(valorRecebido - total) : 0
      const numero = gerarNumero()

      const result = db.prepare(`
        INSERT INTO pedidos (numero, cliente_id, cliente_nome, cliente_telefone, cliente_endereco,
          origem, status, forma_pagamento, forma_pagamento2, valor_pago, valor_pago2,
          subtotal, desconto, taxa_entrega, total, troco, observacao, token_rastreio, pedido_online_id, operacao_racha, dados_racha_hash)
        VALUES (@numero, @cliente_id, @cliente_nome, @cliente_telefone, @cliente_endereco,
          @origem, @status, @forma_pagamento, @forma_pagamento2, @valor_pago, @valor_pago2,
          @subtotal, @desconto, @taxa_entrega, @total, @troco, @observacao, @token, @pedido_online_id, @operacao_racha, @dados_racha_hash)
      `).run({
        numero, token,
        cliente_id: data.cliente_id || null,
        cliente_nome: data.cliente_nome || null,
        cliente_telefone: data.cliente_telefone || null,
        cliente_endereco: data.cliente_endereco || null,
        origem,
        status: statusInicial,
        forma_pagamento: data.forma_pagamento,
        forma_pagamento2: data.forma_pagamento2 || null,
        valor_pago: valorPago,
        valor_pago2: valorPago2,
        subtotal,
        desconto,
        taxa_entrega: taxaEntrega,
        total,
        troco,
        observacao: data.observacao || null,
        pedido_online_id: data.pedido_online_id || null,
        operacao_racha: racha ? data.operacao_racha : null,
        dados_racha_hash: dadosRachaHash,
      })

      const pedidoId = result.lastInsertRowid as number

      // Insere itens e baixa estoque (checa saldo disponível item a item)
      for (const item of itensResolvidos) {
        db.prepare(`
          INSERT INTO itens_pedido (pedido_id, produto_id, produto_unidade_id, nome, tipo, quantidade, preco_unitario, desconto, total)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(pedidoId, item.produto_id, item.produto_unidade_id || null, item.nome,
          item.tipo || 'unidade', item.quantidade, item.preco_unitario, item.desconto || 0, item.total)

        baixarEstoqueItem(db, item, pedidoId, 'Venda PDV')
      }

      // Fiado
      if (data.forma_pagamento === 'fiado' && data.cliente_id) {
        const cliente = db.prepare('SELECT saldo_fiado FROM clientes WHERE id = ?').get(data.cliente_id) as any
        const saldoAnt = cliente?.saldo_fiado || 0
        const saldoPost = arredondarDinheiro(saldoAnt + total)
        db.prepare(`INSERT INTO fiado_movimentacoes (cliente_id, tipo, valor, saldo_anterior, saldo_posterior, descricao, referencia_pedido_id) VALUES (?, 'debito', ?, ?, ?, 'Venda fiado', ?)`).run(data.cliente_id, total, saldoAnt, saldoPost, pedidoId)
        db.prepare('UPDATE clientes SET saldo_fiado = ? WHERE id = ?').run(saldoPost, data.cliente_id)
      }

      // Caixa
      if (racha && sessao) {
        const registrarParte = db.prepare(`
          INSERT INTO pedido_pagamentos (pedido_id, meio, valor_centavos, recebido_centavos) VALUES (?, ?, ?, ?)
        `)
        const registrarEntrada = db.prepare(`
          INSERT INTO caixa_movimentacoes (sessao_id, tipo, valor, descricao, forma_pagamento, referencia_pedido_id, pagamento_pedido_id)
          VALUES (?, 'entrada', ?, ?, ?, ?, ?)
        `)
        for (const [indice, parte] of pagamentos.entries()) {
          const id = registrarParte.run(pedidoId, parte.meio, parte.valor_centavos, parte.recebido_centavos).lastInsertRowid
          registrarEntrada.run(sessao.id, parte.valor_centavos / 100,
            `Venda #${numero} · Racha ${indice + 1}/${pagamentos.length}`, parte.meio, pedidoId, id)
        }
      } else if (sessao && data.forma_pagamento !== 'fiado') {
        db.prepare(`
          INSERT INTO caixa_movimentacoes (sessao_id, tipo, valor, descricao, forma_pagamento, referencia_pedido_id)
          VALUES (?, 'entrada', ?, ?, ?, ?)
        `).run(sessao.id, total, `Venda #${numero}`, data.forma_pagamento, pedidoId)
      }

      return { id: pedidoId, numero, token, itens: itensResolvidos, subtotal, desconto, total, troco,
        forma_pagamento: data.forma_pagamento, forma_pagamento2: data.forma_pagamento2 || null,
        valor_pago: valorPago, valor_pago2: valorPago2, pagamentos: racha ? pagamentosPedido(db, pedidoId) : [] }
    })

    const pedido = tx.immediate()
    // Sync Supabase em background
    syncPedidoSupabase(pedido.id).catch(() => {})

    return pedido
  })

  ipcMain.handle('pedidos:update-status', async (_, id: number, status: string, extra: any = {}) => {
    const db = getDb()

    const pedidoAtual = db.prepare('SELECT status FROM pedidos WHERE id = ?').get(id) as any
    if (!pedidoAtual) throw new Error('Pedido não encontrado')
    if (pedidoAtual.status === 'cancelado' && status !== 'cancelado') {
      throw new Error('Pedido cancelado não pode mudar de status (estoque/fiado já foram estornados).')
    }

    if (status === 'cancelado') {
      const tx = db.transaction(() => estornarPedido(db, id, extra.motivo_cancelamento || extra.motivo || null))
      tx.immediate()
    } else if (extra.motoboy_id) {
      db.prepare('UPDATE pedidos SET status = ?, motoboy_id = ?, updated_at = datetime(\'now\') WHERE id = ?')
        .run(status, extra.motoboy_id, id)

      // Registra entrega
      db.prepare(`INSERT INTO entregas (pedido_id, motoboy_id, saiu_as) VALUES (?, ?, datetime('now'))`)
        .run(id, extra.motoboy_id)
    } else if (status === 'entregue') {
      db.prepare(`UPDATE pedidos SET status = 'entregue', updated_at = datetime('now') WHERE id = ?`).run(id)
      db.prepare(`UPDATE entregas SET status = 'entregue', entregue_as = datetime('now') WHERE pedido_id = ? AND status = 'em_andamento'`).run(id)
    } else {
      db.prepare(`UPDATE pedidos SET status = ?, updated_at = datetime('now') WHERE id = ?`).run(status, id)
    }

    syncPedidoSupabase(id).catch(() => {})
    return true
  })

  ipcMain.handle('pedidos:cancel', async (_, id: number, motivo: string) => {
    const db = getDb()
    const tx = db.transaction(() => estornarPedido(db, id, motivo))
    tx.immediate()
    syncPedidoSupabase(id).catch(() => {})
    return true
  })

  ipcMain.handle('pedidos:get-token', (_, id: number) => {
    const db = getDb()
    const pedido = db.prepare('SELECT token_rastreio FROM pedidos WHERE id = ?').get(id) as any
    return pedido?.token_rastreio
  })

  ipcMain.handle('pedidos:get-online', async () => {
    const licenca = getDb().prepare('SELECT * FROM licenca LIMIT 1').get() as any
    if (!licenca?.supabase_loja_id) return []

    const { data } = await supabase
      .from('pedidos_online')
      .select('*')
      .eq('loja_id', licenca.supabase_loja_id)
      .eq('sincronizado', false)
      .in('status', ['novo'])
      .order('created_at', { ascending: false })

    return data || []
  })

  ipcMain.handle('pedidos:aceitar-online', async (_, pedidoOnlineId: string) => {
    const db = getDb()
    console.log('[aceitar-online] iniciando, id:', pedidoOnlineId)

    const concorrente = aceitesOnlineEmAndamento.has(pedidoOnlineId)
    aceitesOnlineEmAndamento.add(pedidoOnlineId)
    totalAceitesPorPedido.set(pedidoOnlineId, (totalAceitesPorPedido.get(pedidoOnlineId) ?? 0) + 1)

    try {
      const buscarPedidoLocal = db.prepare('SELECT id, numero FROM pedidos WHERE pedido_online_id = ?')
      const jaAceito = buscarPedidoLocal.get(pedidoOnlineId) as { id: number; numero: string } | undefined
      if (jaAceito) {
        console.log('[aceitar-online] pedido já aceito anteriormente, id:', jaAceito.id)
        const confirmado = concorrente || await sincronizarAceiteOnline(pedidoOnlineId, jaAceito.id, true)
        return {
          ok: true, pedido_id: jaAceito.id, numero: jaAceito.numero, jaExistia: true,
          ...(!confirmado && { sincronizacaoPendente: true }),
        }
      }

      // 1. Busca o pedido no Supabase
      const { data: online, error: fetchErr } = await supabase
        .from('pedidos_online')
        .select('*')
        .eq('id', pedidoOnlineId)
        .single()

      if (fetchErr) {
        console.error('[aceitar-online] erro ao buscar pedido_online:', fetchErr.message)
        return { ok: false, erro: `Erro ao buscar pedido: ${fetchErr.message}` }
      }
      if (!online) return { ok: false, erro: 'Pedido não encontrado no Supabase' }

      console.log('[aceitar-online] pedido online carregado:', {
        cliente: online.cliente_nome,
        total: online.total,
        itens: Array.isArray(online.itens) ? online.itens.length : typeof online.itens,
        token: online.token_rastreio,
      })

      // 2. Garante que itens é um array
      const onlineItens: any[] = Array.isArray(online.itens) ? online.itens : []

      // 3. Resolve produto_local_id: items do cardápio têm produto_id (UUID de cardapio_produtos)
      const prodUuids = [...new Set(onlineItens.map((i: any) => i.produto_id).filter(Boolean))]
      const localIdMap: Record<string, number> = {}

      if (prodUuids.length > 0) {
        const { data: mapa, error: mapaErr } = await supabase
          .from('cardapio_produtos')
          .select('id, produto_local_id')
          .in('id', prodUuids)
        if (mapaErr) console.error('[aceitar-online] erro ao buscar mapa de produtos:', mapaErr.message)
        for (const row of mapa || []) {
          if (row.produto_local_id) localIdMap[row.id] = row.produto_local_id
        }
      }

      console.log('[aceitar-online] localIdMap:', localIdMap)

      const unidadeIds = [...new Set(onlineItens
        .filter(item => item.unidade_id && item.tipo && item.tipo !== 'unidade')
        .map(item => item.unidade_id))]
      const unidadesOnline = new Map<string, { produto_id: string; unidade_local_id: number | null }>()
      if (unidadeIds.length > 0) {
        try {
          const { data, error } = await supabase
            .from('cardapio_unidades')
            .select('id, produto_id, unidade_local_id')
            .in('id', unidadeIds)
          if (error) throw error
          for (const unidade of data ?? []) unidadesOnline.set(unidade.id, unidade)
        } catch (error) {
          console.error('[aceitar-online] erro ao consultar unidades do cardápio:', error)
          return { ok: false, erro: 'Não foi possível consultar as unidades do cardápio. Tente novamente.' }
        }
      }

      type UnidadeLocal = { id: number; tipo: string; preco_venda: number }
      const buscarPorId = db.prepare(
        'SELECT id, tipo, preco_venda FROM produto_unidades WHERE id = ? AND produto_id = ? AND ativo = 1'
      )
      const buscarPorTipo = db.prepare(
        'SELECT id, tipo, preco_venda FROM produto_unidades WHERE produto_id = ? AND tipo = ? AND ativo = 1 LIMIT 2'
      )
      const itensResolvidos = onlineItens.map(item => {
        const produtoId = localIdMap[item.produto_id] || item.produto_local_id
        if (!produtoId) throw new Error(`Produto local não encontrado para "${item.nome}".`)

        const tipo = item.tipo || 'unidade'
        const publicada = tipo === 'unidade' ? undefined : unidadesOnline.get(item.unidade_id)
        if (publicada && item.produto_id && publicada.produto_id !== item.produto_id) {
          throw new Error(`A unidade do cardápio não pertence ao produto "${item.nome}".`)
        }

        let unidade: UnidadeLocal | undefined
        if (publicada?.unidade_local_id != null) {
          unidade = buscarPorId.get(publicada.unidade_local_id, produtoId) as UnidadeLocal | undefined
        } else {
          const candidatas = buscarPorTipo.all(produtoId, tipo) as UnidadeLocal[]
          if (candidatas.length === 0) {
            throw new Error(`Não há apresentação local ativa do tipo "${tipo}" para "${item.nome}".`)
          }
          if (candidatas.length > 1) {
            throw new Error(`Há mais de uma apresentação ativa do tipo "${tipo}" para "${item.nome}".`)
          }
          unidade = candidatas[0]
        }
        if (!unidade) {
          throw new Error(`Não foi encontrada uma unidade local ativa que pertença ao produto "${item.nome}".`)
        }

        return {
          produto_id: produtoId,
          produto_unidade_id: unidade.id,
          nome: item.nome,
          tipo: unidade.tipo,
          quantidade: item.quantidade,
          preco_unitario: unidade.preco_venda,
          total: aplicarDesconto(unidade.preco_venda * item.quantidade, 0),
        }
      })

      const token = online.token_rastreio
      const taxaEntregaOnline = online.taxa_entrega ?? 0
      const formaPagamento = online.forma_pagamento || 'pix'

      // 4. Transação: cliente + pedido + itens + estoque + caixa + fiado
      const tx = db.transaction(() => {
        const existente = buscarPedidoLocal.get(pedidoOnlineId) as { id: number; numero: string } | undefined
        if (existente) return { pedidoId: existente.id, numero: existente.numero, jaExistia: true }

        const numero = gerarNumero()
        console.log('[aceitar-online] iniciando transação SQLite, numero:', numero)

        // ── Resolve cliente_id ────────────────────────────────────────────
        let clienteId: number | null = null
        const telefone = online.cliente_telefone?.replace(/\D/g, '') || null
        if (telefone) {
          const existente = db.prepare(
            "SELECT id FROM clientes WHERE replace(replace(replace(telefone,' ',''),'-',''),'(','') LIKE ?"
          ).get(`%${telefone}%`) as any
          if (existente) {
            clienteId = existente.id
          } else {
            const novo = db.prepare(
              'INSERT INTO clientes (nome, telefone, ativo) VALUES (?, ?, 1)'
            ).run(online.cliente_nome || 'Cliente Online', online.cliente_telefone)
            clienteId = novo.lastInsertRowid as number
            console.log('[aceitar-online] cliente criado, id:', clienteId)
          }
        }

        const subtotal = arredondarDinheiro(itensResolvidos.reduce((s: number, i: any) => s + i.total, 0))
        const total = arredondarDinheiro(subtotal + taxaEntregaOnline)

        // ── INSERT pedido ─────────────────────────────────────────────────
        const result = db.prepare(`
          INSERT INTO pedidos (numero, cliente_id, cliente_nome, cliente_telefone, cliente_endereco,
            origem, status, forma_pagamento, subtotal, desconto, taxa_entrega, total, valor_pago,
            troco, observacao, token_rastreio, pedido_online_id)
          VALUES (?, ?, ?, ?, ?, 'online', 'novo', ?, ?, 0, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          numero,
          clienteId,
          online.cliente_nome || null,
          online.cliente_telefone || null,
          online.cliente_endereco || null,
          formaPagamento,
          subtotal,
          taxaEntregaOnline,
          total,
          total,
          online.troco_para ? online.troco_para - total : 0,
          online.observacao || null,
          token || null,
          pedidoOnlineId,
        )

        const pedidoId = result.lastInsertRowid as number
        console.log('[aceitar-online] pedido inserido, id:', pedidoId)

        // ── Itens + estoque (checa saldo disponível item a item) ───────────
        for (const item of itensResolvidos) {
          db.prepare(`
            INSERT INTO itens_pedido (pedido_id, produto_id, produto_unidade_id, nome, tipo, quantidade, preco_unitario, desconto, total)
            VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)
          `).run(
            pedidoId, item.produto_id ?? null, item.produto_unidade_id ?? null,
            item.nome, item.tipo, item.quantidade, item.preco_unitario, item.total,
          )

          baixarEstoqueItem(db, item, pedidoId, 'Venda Online')
        }

        // ── Caixa ─────────────────────────────────────────────────────────
        const sessao = db.prepare("SELECT id FROM caixa_sessoes WHERE status = 'aberto' LIMIT 1").get() as any
        if (sessao && formaPagamento !== 'fiado') {
          db.prepare(`
            INSERT INTO caixa_movimentacoes (sessao_id, tipo, valor, descricao, forma_pagamento, referencia_pedido_id)
            VALUES (?, 'entrada', ?, ?, ?, ?)
          `).run(sessao.id, total, `Venda Online #${numero}`, formaPagamento, pedidoId)
        }

        // ── Fiado ─────────────────────────────────────────────────────────
        if (formaPagamento === 'fiado' && clienteId) {
          const cliente = db.prepare('SELECT saldo_fiado FROM clientes WHERE id = ?').get(clienteId) as any
          const saldoAnt = cliente?.saldo_fiado ?? 0
          const saldoPost = arredondarDinheiro(saldoAnt + total)
          db.prepare(`
            INSERT INTO fiado_movimentacoes (cliente_id, tipo, valor, saldo_anterior, saldo_posterior, descricao, referencia_pedido_id)
            VALUES (?, 'debito', ?, ?, ?, 'Venda Online fiado', ?)
          `).run(clienteId, total, saldoAnt, saldoPost, pedidoId)
          db.prepare('UPDATE clientes SET saldo_fiado = ? WHERE id = ?').run(saldoPost, clienteId)
          console.log('[aceitar-online] fiado registrado, cliente_id:', clienteId, 'saldo:', saldoPost)
        }

        return { pedidoId, numero, jaExistia: false }
      })

      const { pedidoId, numero, jaExistia } = tx.immediate()
      console.log('[aceitar-online] transação concluída, pedido_id:', pedidoId)

      if (jaExistia) return { ok: true, pedido_id: pedidoId, numero, jaExistia: true }
      const confirmado = await sincronizarAceiteOnline(pedidoOnlineId, pedidoId)
      return { ok: true, pedido_id: pedidoId, numero, ...(!confirmado && { sincronizacaoPendente: true }) }
    } catch (e: any) {
      console.error('[aceitar-online] ERRO INESPERADO:', e?.message)
      console.error('[aceitar-online] stack:', e?.stack)
      return { ok: false, erro: e?.message || 'Erro desconhecido ao aceitar pedido' }
    } finally {
      // Outra chamada pode ter gravado o pedido e ainda estar sincronizando.
      const restantes = (totalAceitesPorPedido.get(pedidoOnlineId) ?? 1) - 1
      if (restantes === 0) {
        totalAceitesPorPedido.delete(pedidoOnlineId)
        aceitesOnlineEmAndamento.delete(pedidoOnlineId)
      } else {
        totalAceitesPorPedido.set(pedidoOnlineId, restantes)
      }
    }
  })

  ipcMain.handle('pedidos:imprimir', (_, id: number) => {
    // Impressão via electron-pos-printer
    return true
  })
}
