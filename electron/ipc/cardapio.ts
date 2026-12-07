import { ipcMain } from 'electron'
import { getDb } from '../database'
import { supabaseAdmin as supabase, supabase as supabaseAnon } from '../lib/supabase'
import fs from 'fs'
import path from 'path'

async function enviarFoto(lojaId: string, chave: string, produtoLocalId: number, filePath: string): Promise<string> {
  if (!fs.existsSync(filePath)) throw new Error('Arquivo da foto não encontrado.')
  const fileBuffer = fs.readFileSync(filePath)
  const ext = path.extname(filePath).slice(1).toLowerCase() || 'jpg'
  const { data, error } = await supabaseAnon.functions.invoke('upload-foto-produto', {
    body: { fileBase64: fileBuffer.toString('base64'), ext, lojaId, produtoLocalId, chave },
  })
  if (error || !data?.publicUrl) {
    throw new Error(data?.error || error?.message || 'Resposta inválida do serviço de fotos.')
  }

  const foto = await supabaseAnon.from('cardapio_produtos').select('foto_url')
    .eq('loja_id', lojaId).eq('produto_local_id', produtoLocalId).maybeSingle()
  if (foto.error || foto.data?.foto_url !== data.publicUrl) {
    throw new Error(foto.error?.message || 'O arquivo foi enviado, mas a foto não foi vinculada ao produto online.')
  }
  return data.publicUrl
}

export function registerCardapioHandlers() {
  ipcMain.handle('cardapio:get-produtos', () => {
    const db = getDb()
    return db.prepare(`
      SELECT p.*, pu.tipo, pu.preco_venda, pu.quantidade_base,
        c.nome as categoria_nome
      FROM produtos p
      LEFT JOIN produto_unidades pu ON pu.produto_id = p.id AND pu.ativo = 1
      LEFT JOIN categorias c ON c.id = p.categoria_id
      WHERE p.ativo = 1
      ORDER BY c.ordem, p.nome
    `).all()
  })

  ipcMain.handle('cardapio:update-produtos', async (_, produtoIds: number[]) => {
    const db = getDb()
    const licenca = db.prepare('SELECT * FROM licenca LIMIT 1').get() as any
    if (!licenca?.supabase_loja_id) return { ok: false, erro: 'Loja não configurada na nuvem' }

    const lojaId = licenca.supabase_loja_id

    // Carrega produtos com categoria do SQLite local
    const placeholders = produtoIds.map(() => '?').join(',')
    const produtos = db.prepare(`
      SELECT p.id, p.nome, p.descricao, p.ativo, p.foto_path,
             c.id as cat_id, c.nome as cat_nome, c.ordem as cat_ordem
      FROM produtos p
      LEFT JOIN categorias c ON c.id = p.categoria_id
      WHERE p.id IN (${placeholders})
    `).all(...produtoIds) as any[]

    if (produtos.length === 0) return { ok: true, synced: 0 }

    // Monta o payload com categoria + unidades de cada produto. O upsert no
    // Supabase é feito pela Edge Function `sync-cardapio` (service_role no
    // servidor), evitando o erro de RLS na versão instalada (que só tem anon).
    const payload = produtos.map(p => {
      const unidades = db.prepare(`
        SELECT id, tipo, quantidade_base, preco_venda
        FROM produto_unidades WHERE produto_id = ? AND ativo = 1
      `).all(p.id) as any[]

      return {
        produto_local_id: p.id,
        nome: p.nome,
        descricao: p.descricao || null,
        ativo: p.ativo === 1,
        categoria: p.cat_id ? { local_id: p.cat_id, nome: p.cat_nome, ordem: p.cat_ordem || 0 } : null,
        unidades: unidades.map(u => ({
          unidade_local_id: u.id,
          tipo: u.tipo,
          quantidade_base: u.quantidade_base,
          preco: u.preco_venda,
        })),
      }
    })

    const { data, error } = await supabaseAnon.functions.invoke('sync-cardapio', {
      body: { lojaId, produtos: payload, chave: licenca.chave },
    })
    if (error) return { ok: false, erro: 'Falha na sincronização: ' + error.message }
    if ((data as any)?.error) return { ok: false, erro: 'Falha na sincronização: ' + (data as any).error }

    const comFoto = produtos.filter(p => p.foto_path)
    const fotos: Record<number, string> = {}
    const falhas_fotos: { nome: string; erro: string }[] = []
    // A sincronização cria o produto antes de enviar a foto e conserva as imagens já publicadas.
    for (let inicio = 0; inicio < comFoto.length; inicio += 100) {
      const lote = comFoto.slice(inicio, inicio + 100)
      const online = await supabaseAnon.from('cardapio_produtos').select('produto_local_id,foto_url')
        .eq('loja_id', lojaId).in('produto_local_id', lote.map(p => p.id))
      if (online.error) {
        for (const produto of lote) falhas_fotos.push({ nome: produto.nome, erro: 'Não foi possível consultar as fotos online.' })
        continue
      }

      const porId = new Map(online.data.map(row => [Number(row.produto_local_id), row.foto_url]))
      for (const produto of lote) {
        const fotoPublicada = porId.get(produto.id)
        if (fotoPublicada) {
          fotos[produto.id] = fotoPublicada
          continue
        }
        if (!porId.has(produto.id)) {
          falhas_fotos.push({ nome: produto.nome, erro: 'Produto ainda não está no cardápio online.' })
          continue
        }
        try {
          fotos[produto.id] = await enviarFoto(lojaId, licenca.chave, produto.id, produto.foto_path)
        } catch (error) {
          falhas_fotos.push({ nome: produto.nome, erro: error instanceof Error ? error.message : String(error) })
        }
      }
    }

    return { ok: true, synced: data?.synced ?? produtos.length, fotos, falhas_fotos }
  })

  ipcMain.handle('cardapio:get-fotos', async () => {
    const db = getDb()
    const licenca = db.prepare('SELECT * FROM licenca LIMIT 1').get() as any
    if (!licenca?.supabase_loja_id) return {}

    const { data } = await supabase
      .from('cardapio_produtos')
      .select('produto_local_id, foto_url')
      .eq('loja_id', licenca.supabase_loja_id)
      .not('foto_url', 'is', null)

    if (!data) return {}
    return Object.fromEntries(data.map((r: any) => [r.produto_local_id, r.foto_url]))
  })

  ipcMain.handle('cardapio:upload-foto', async (_, produtoLocalIdStr: string, filePath: string) => {
    const db = getDb()
    const licenca = db.prepare('SELECT * FROM licenca LIMIT 1').get() as any
    if (!licenca?.supabase_loja_id) return { ok: false, erro: 'Loja não configurada na nuvem' }

    const lojaId = licenca.supabase_loja_id
    const produtoLocalId = Number(produtoLocalIdStr)
    if (!Number.isSafeInteger(produtoLocalId) ||
        !db.prepare('SELECT 1 FROM produtos WHERE id = ?').get(produtoLocalId)) {
      return { ok: false, erro: 'Produto não encontrado.' }
    }
    if (!fs.existsSync(filePath)) return { ok: false, erro: 'Arquivo não encontrado' }
    const online = await supabaseAnon.from('cardapio_produtos').select('id')
      .eq('loja_id', lojaId).eq('produto_local_id', produtoLocalId).maybeSingle()
    if (online.error) return { ok: false, erro: 'Não foi possível consultar o produto no cardápio online.' }
    try {
      const fotoUrl = online.data ? await enviarFoto(lojaId, licenca.chave, produtoLocalId, filePath) : undefined
      db.prepare("UPDATE produtos SET foto_path = ?, updated_at = datetime('now') WHERE id = ?")
        .run(filePath, produtoLocalId)
      return { ok: true, foto_url: fotoUrl, foto_path: filePath }
    } catch (error) {
      return { ok: false, erro: error instanceof Error ? error.message : String(error) }
    }
  })

  ipcMain.handle('cardapio:sync', async () => {
    const db = getDb()
    const licenca = db.prepare('SELECT * FROM licenca LIMIT 1').get() as any
    if (!licenca?.supabase_loja_id) return { ok: false }

    const config = db.prepare("SELECT chave, valor FROM configuracoes WHERE chave LIKE 'loja_%'").all() as any[]
    const cfg = Object.fromEntries(config.map((r: any) => [r.chave.replace('loja_', ''), r.valor]))

    await supabase.from('lojas').update({
      cardapio_ativo: cfg.cardapio_ativo === 'true',
      taxa_entrega: parseFloat(cfg.taxa_entrega || '0'),
      pedido_minimo: parseFloat(cfg.pedido_minimo || '0'),
    }).eq('id', licenca.supabase_loja_id)

    return { ok: true }
  })
}
