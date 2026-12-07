const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { randomUUID } = require('node:crypto')
const { spawnSync } = require('node:child_process')
const Module = require('node:module')

// O SQLite nativo do aplicativo usa a ABI do Electron.
if (process.env.ELECTRON_RUN_AS_NODE !== '1') {
  const result = spawnSync(require('electron'), [__filename], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    stdio: 'pipe', encoding: 'utf8',
  })
  process.stdout.write(result.stdout ?? '')
  process.stderr.write(result.stderr ?? '')
  if (result.error) console.error(result.error)
  process.exit(result.status ?? 1)
}

const ts = require('typescript')
require.extensions['.ts'] = (mod, file) => mod._compile(ts.transpileModule(fs.readFileSync(file, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
}).outputText, file)

const handlers = new Map()
const load = Module._load
Module._load = function (name, ...args) {
  if (name === 'electron') return { ipcMain: { handle: (channel, cb) => handlers.set(channel, cb) } }
  if (name === '../lib/supabase') return { supabaseAdmin: {} }
  return load.call(this, name, ...args)
}

const database = require('../electron/database.ts')
require('../electron/ipc/pedidos.ts').registerPedidoHandlers()
require('../electron/ipc/caixa.ts').registerCaixaHandlers()
require('../electron/ipc/financeiro.ts').registerFinanceiroHandlers()
require('../electron/ipc/relatorios.ts').registerRelatorioHandlers()
const { dividirCentavos } = require('../electron/lib/racha.ts')
const { dataLocal } = require('../electron/lib/datas.ts')
Module._load = load

function ipc(channel, ...args) {
  assert.ok(handlers.has(channel), channel)
  return handlers.get(channel)(null, ...args)
}

const cents = value => Math.round(value * 100)
const pasta = fs.mkdtempSync(path.join(os.tmpdir(), 'depgest-racha-'))
const arquivo = path.join(pasta, 'teste.db')
let db

async function testar() {
  db = await database.initDatabase(arquivo)
  db.exec(`
    INSERT INTO produtos (id, nome) VALUES (1, 'Produto teste');
    INSERT INTO produto_unidades (id, produto_id, tipo, preco_venda) VALUES (1, 1, 'unidade', 100.01);
    INSERT INTO estoque_movimentacoes (produto_id, produto_unidade_id, tipo, quantidade)
      VALUES (1, 1, 'entrada', 20);
    INSERT INTO clientes (id, nome) VALUES (1, 'Cliente teste');
  `)
  const sessao = ipc('caixa:abrir', 100).id
  const base = {
    origem: 'balcao', total: 100.01,
    itens: [{ produto_id: 1, produto_unidade_id: 1, nome: 'Produto teste', quantidade: 1, tipo: 'unidade' }],
  }
  const legado = await ipc('pedidos:create', { ...base, forma_pagamento: 'pix' })
  db.exec(`
    DROP INDEX idx_caixa_pagamento_tipo;
    DROP INDEX idx_pedidos_operacao_racha;
    ALTER TABLE caixa_movimentacoes DROP COLUMN pagamento_pedido_id;
    ALTER TABLE pedidos DROP COLUMN operacao_racha;
    ALTER TABLE pedidos DROP COLUMN dados_racha_hash;
    DROP TABLE pedido_pagamentos;
    PRAGMA user_version = 2;
  `)
  db.close()
  db = await database.initDatabase(arquivo)
  assert.equal(db.pragma('user_version', { simple: true }), 3)
  const Sqlite = require('better-sqlite3')
  const backup = new Sqlite(arquivo + '.pre-migration.db', { readonly: true })
  try {
    assert.equal(backup.pragma('user_version', { simple: true }), 2)
    assert.equal(backup.pragma('integrity_check', { simple: true }), 'ok')
    assert.equal(backup.prepare('SELECT id FROM pedidos').pluck().get(), legado.id)
  } finally {
    backup.close()
  }
  assert.deepEqual(ipc('pedidos:get', legado.id).pagamentos, [])
  assert.equal(ipc('caixa:list-movimentacoes', sessao)[0].pedido_numero, legado.numero)

  const particao = dividirCentavos(10001, 4)
  assert.deepEqual(particao, [2501, 2500, 2500, 2500])
  const meios = ['dinheiro', 'pix', 'debito', 'credito']
  const pagamentos = meios.map((meio, i) => ({
    meio, valor_centavos: particao[i], recebido_centavos: i === 0 ? 5000 : particao[i],
  }))
  const dados = { ...base, forma_pagamento: 'racha', operacao_racha: randomUUID(), pagamentos }
  const quantidade = tabela => db.prepare('SELECT COUNT(*) FROM ' + tabela).pluck().get()
  const entradas = id => ipc('caixa:list-movimentacoes', sessao).filter(m => m.pedido_id === id).reverse()
  const periodo = { inicio: dataLocal(), fim: dataLocal() }
  const financeiro = () => ipc('financeiro:get-fluxo', periodo)
  const relatorios = () => ipc('relatorios:vendas', periodo)
  await assert.rejects(ipc('pedidos:create', { ...dados, pagamentos: pagamentos.slice(0, 3) }), /soma/)
  await assert.rejects(ipc('pedidos:create', { ...dados, pagamentos: [...pagamentos, pagamentos[1]] }), /soma/)
  for (const [indice, recebido_centavos] of [[0, 2500], [1, 2510]]) {
    const invalidos = pagamentos.map((p, i) => i === indice ? { ...p, recebido_centavos } : p)
    await assert.rejects(ipc('pedidos:create', { ...dados, pagamentos: invalidos }), /valores recebidos/)
  }
  await assert.rejects(ipc('pedidos:create', { ...dados, origem: 'online' }), /inválidos/)
  await assert.rejects(ipc('pedidos:create', { ...dados, forma_pagamento: 'fiado', cliente_id: 1 }), /inválidos/)

  db.exec(`
    CREATE TEMP TRIGGER falha_teste BEFORE INSERT ON caixa_movimentacoes
      WHEN NEW.forma_pagamento = 'credito' BEGIN SELECT RAISE(ABORT, 'falha de teste'); END;
  `)
  await assert.rejects(ipc('pedidos:create', dados), /falha de teste/)
  assert.equal(quantidade('pedidos'), 1)
  assert.equal(quantidade('pedido_pagamentos'), 0)
  assert.equal(quantidade('estoque_movimentacoes'), 2)
  assert.equal(quantidade('caixa_movimentacoes'), 1)
  db.exec('DROP TRIGGER falha_teste')

  const venda = await ipc('pedidos:create', dados)
  assert.equal(venda.troco, 24.99)
  assert.equal(venda.valor_pago, 125)
  assert.equal(venda.numero, '000002')
  assert.equal((await ipc('pedidos:create', structuredClone(dados))).id, venda.id)
  await assert.rejects(ipc('pedidos:create', { ...dados, observacao: 'alterada' }), /já pertence/)
  assert.equal(quantidade('pedidos'), 2)
  assert.equal(quantidade('estoque_movimentacoes'), 3)
  assert.deepEqual(ipc('pedidos:get', venda.id).pagamentos.map(({ id, ...parte }) => parte), pagamentos)
  assert.deepEqual(entradas(venda.id).map(m => [m.forma_pagamento, cents(m.valor), m.pedido_numero]),
    meios.map((meio, i) => [meio, particao[i], venda.numero]))
  assert.ok(entradas(venda.id).every(m => m.forma_pedido === 'racha' && m.pagamento_pedido_id))
  const resumo = ipc('caixa:get-resumo')
  assert.deepEqual(meios.map(meio => cents(resumo[meio])), [2501, 12501, 2500, 2500])
  assert.equal(resumo.saldo_gaveta, 125.01)
  assert.equal(cents(financeiro().entradas[0].total), 20002)
  assert.equal(financeiro().movimentacoes.filter(m => m.pedido_id === venda.id).length, 4)
  assert.equal(cents(ipc('financeiro:get-dre', periodo).receitaBruta), 20002)
  assert.equal(relatorios().totais.total_pedidos, 2)
  assert.equal(cents(relatorios().totais.total_vendas), 20002)

  const repetidos = await ipc('pedidos:create', {
    ...dados, operacao_racha: randomUUID(),
    pagamentos: [1000, 2000, 3000, 4001].map(valor => ({
      meio: 'pix', valor_centavos: valor, recebido_centavos: valor,
    })),
  })
  assert.equal(entradas(repetidos.id).length, 4)
  const pix = relatorios().porFormaPagamento.find(item => item.forma_pagamento === 'pix')
  assert.equal(pix.pedidos, 3)
  assert.equal(cents(pix.total), 22502)
  const fiado = await ipc('pedidos:create', { ...base, forma_pagamento: 'fiado', cliente_id: 1 })
  assert.equal(db.prepare('SELECT saldo_fiado FROM clientes WHERE id = 1').pluck().get(), 100.01)
  assert.equal(entradas(fiado.id).length, 0)
  const online = await ipc('pedidos:create', { ...base, origem: 'online', forma_pagamento: 'credito' })
  assert.equal(ipc('pedidos:get', online.id).status, 'novo')
  assert.equal(entradas(online.id).length, 1)

  ipc('caixa:fechar', { contagem_fisica: 125.01 })
  assert.equal(ipc('caixa:get-historico').find(s => s.id === sessao).valor_final, 125.01)
  assert.equal(entradas(venda.id).length, 4)
  await assert.rejects(ipc('pedidos:create', { ...dados, operacao_racha: randomUUID() }), /Abra o caixa/)
  assert.equal((await ipc('pedidos:create', dados)).id, venda.id)
  const estoqueAntes = quantidade('estoque_movimentacoes')
  await assert.rejects(ipc('pedidos:cancel', venda.id, 'Teste'), /Abra o caixa/)
  assert.equal(quantidade('estoque_movimentacoes'), estoqueAntes)
  assert.equal(ipc('pedidos:get', venda.id).status, 'entregue')

  const novaSessao = ipc('caixa:abrir', 100).id
  await ipc('pedidos:update-status', venda.id, 'cancelado', { motivo_cancelamento: 'Teste' })
  await ipc('pedidos:cancel', venda.id, 'Teste repetido')
  const estornos = ipc('caixa:list-movimentacoes', novaSessao).reverse()
  assert.deepEqual(estornos.map(m => [m.tipo, m.forma_pagamento, cents(m.valor), m.pedido_numero]),
    meios.map((meio, i) => ['saida', meio, particao[i], venda.numero]))
  assert.equal(ipc('caixa:get-resumo').saldo_gaveta, 74.99)
  assert.equal(quantidade('estoque_movimentacoes'), estoqueAntes + 1)
  assert.equal(financeiro().movimentacoes.filter(m => m.pedido_id === venda.id).length, 8)
  assert.equal(cents(financeiro().saidas[0].total), 10001)
  assert.equal(cents(ipc('financeiro:get-dre', periodo).receitaBruta), 30003)
  assert.equal(relatorios().totais.total_pedidos, 4)
  assert.equal(ipc('pedidos:get', venda.id).pagamentos.length, 4)
  assert.equal(db.pragma('integrity_check', { simple: true }), 'ok')
  assert.deepEqual(db.pragma('foreign_key_check'), [])
}

testar().then(() => {
  console.log('Racha validado: migração, pagamentos, saldo físico, estoque, histórico, financeiro, estornos e vendas anteriores.')
}).catch(error => {
  console.error(error)
  process.exitCode = 1
}).finally(() => {
  if (db?.open) db.close()
  for (const nome of fs.readdirSync(pasta)) fs.unlinkSync(path.join(pasta, nome))
  fs.rmdirSync(pasta)
})
