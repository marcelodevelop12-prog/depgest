import { ipcMain, app } from 'electron'
import { getDb, restoreDatabase } from '../database'
import path from 'path'
import fs from 'fs'
import { execFileSync } from 'child_process'
import { supabase as supabaseAnon } from '../lib/supabase'

function getConfig(chave: string): string | null {
  const db = getDb()
  const row = db.prepare('SELECT valor FROM configuracoes WHERE chave = ?').get(chave) as any
  return row?.valor ?? null
}

function setConfig(chave: string, valor: string) {
  const db = getDb()
  db.prepare('INSERT OR REPLACE INTO configuracoes (chave, valor) VALUES (?, ?)').run(chave, valor)
}

export function registerConfigHandlers() {
  let restoring = false
  ipcMain.handle('config:get', () => {
    const db = getDb()
    const rows = db.prepare('SELECT chave, valor FROM configuracoes').all() as any[]
    return Object.fromEntries(rows.map(r => [r.chave, r.valor]))
  })

  ipcMain.handle('config:save', (_, data: Record<string, string>) => {
    const db = getDb()
    const stmt = db.prepare('INSERT OR REPLACE INTO configuracoes (chave, valor) VALUES (?, ?)')
    const tx = db.transaction(() => {
      for (const [k, v] of Object.entries(data)) {
        stmt.run(k, String(v))
      }
    })
    tx()
    return true
  })

  ipcMain.handle('config:get-loja', () => {
    const db = getDb()
    const licenca = db.prepare('SELECT * FROM licenca LIMIT 1').get() as any
    const configs = db.prepare('SELECT chave, valor FROM configuracoes WHERE chave LIKE \'loja_%\'').all() as any[]
    const lojaConfig = Object.fromEntries(configs.map(r => [r.chave.replace('loja_', ''), r.valor]))
    return { ...licenca, ...lojaConfig }
  })

  ipcMain.handle('config:save-loja', async (_, data: Record<string, unknown>) => {
    const db = getDb()
    const lojaFields = ['nome', 'cnpj', 'telefone', 'endereco', 'chave_pix', 'logo_url', 'codigo',
      'taxa_entrega', 'pedido_minimo', 'raio_entrega_km', 'cardapio_ativo', 'horario_funcionamento',
      'tempo_entrega', 'tempo_retirada', 'formas_pagamento']

    const tx = db.transaction(() => {
      for (const field of lojaFields) {
        if (data[field] !== undefined) {
          db.prepare('INSERT OR REPLACE INTO configuracoes (chave, valor) VALUES (?, ?)')
            .run(`loja_${field}`, String(data[field]))
        }
      }
    })
    tx()

    // Sync com Supabase
    const licenca = db.prepare('SELECT * FROM licenca LIMIT 1').get() as any
    const configs = db.prepare("SELECT chave, valor FROM configuracoes WHERE chave LIKE 'loja_%'").all() as any[]
    const saved = Object.fromEntries(configs.map(r => [r.chave.replace('loja_', ''), r.valor]))

    const nfc = (v: any) => typeof v === 'string' ? v.normalize('NFC') : v

    // Campos fixos (nome, telefone, etc.) vêm do SQLite; campos dinâmicos preferem data com fallback para saved
    const logoUrl = (data.logo_url as string) || saved.logo_url || null
    const taxaEntrega = data.taxa_entrega !== undefined ? Number(data.taxa_entrega) : (saved.taxa_entrega ? Number(saved.taxa_entrega) : null)
    const pedidoMinimo = data.pedido_minimo !== undefined ? Number(data.pedido_minimo) : (saved.pedido_minimo ? Number(saved.pedido_minimo) : null)
    const cardapioAtivo = data.cardapio_ativo !== undefined
      ? (data.cardapio_ativo === 'true' || data.cardapio_ativo === true)
      : (saved.cardapio_ativo === 'true')
    const tempoEntrega = (data.tempo_entrega as string) || saved.tempo_entrega || null
    const tempoRetirada = (data.tempo_retirada as string) || saved.tempo_retirada || null
    const formasPagamento = (data.formas_pagamento as string) || saved.formas_pagamento || null

    const payload = {
      nome: nfc(saved.nome),
      codigo: nfc(saved.codigo),
      telefone: nfc(saved.telefone),
      endereco: nfc(saved.endereco),
      chave_pix: nfc(saved.chave_pix),
      logo_url: logoUrl,
      taxa_entrega: taxaEntrega,
      pedido_minimo: pedidoMinimo,
      cardapio_ativo: cardapioAtivo,
      tempo_entrega: tempoEntrega,
      tempo_retirada: tempoRetirada,
      formas_pagamento: formasPagamento,
    }

    console.log('[config:save-loja] licenca.supabase_loja_id:', licenca?.supabase_loja_id ?? 'NULL')
    console.log('[config:save-loja] payload Supabase:', JSON.stringify(payload))

    // A escrita em `lojas` acontece na Edge Function `salvar-loja` (service_role no
    // servidor). O licenca_id nunca é enviado pelo app — a function resolve a partir
    // da `chave`, então não dá pra sobrescrever a loja de outro lojista.
    const { data: resp, error: fnError } = await supabaseAnon.functions.invoke('salvar-loja', {
      body: { chave: licenca?.chave, lojaId: licenca?.supabase_loja_id || undefined, payload },
    })

    if (fnError) {
      console.error('[config:save-loja] erro na function:', fnError.message)
      return { ok: false, error: fnError.message, payload }
    }
    if (!resp?.ok) {
      console.error('[config:save-loja] function retornou erro:', resp?.erro)
      return { ok: false, error: resp?.erro || 'Falha ao salvar loja', payload }
    }

    if (!licenca?.supabase_loja_id && resp.lojaId) {
      db.prepare('UPDATE licenca SET supabase_loja_id = ?').run(resp.lojaId)
    }

    console.log('[config:save-loja] ok:', JSON.stringify(resp))
    return { ok: true, updated: resp.updated, payload }
  })

  ipcMain.handle('config:upload-logo', async (_, filePath: string) => {
    const db = getDb()
    if (!filePath || !fs.existsSync(filePath)) {
      throw new Error('Arquivo de imagem não encontrado')
    }

    const licenca = db.prepare('SELECT * FROM licenca LIMIT 1').get() as any
    const ext = path.extname(filePath).slice(1).toLowerCase() || 'jpg'

    let fileBuffer: Buffer
    try {
      fileBuffer = fs.readFileSync(filePath)
    } catch (e: any) {
      throw new Error('Não foi possível ler a imagem: ' + (e?.message || 'erro de leitura'))
    }

    // Upload via Edge Function (a chave admin fica no servidor; o app usa a chave pública).
    const { data, error } = await supabaseAnon.functions.invoke('upload-logo', {
      body: {
        fileBase64: fileBuffer.toString('base64'),
        ext,
        lojaId: licenca?.supabase_loja_id || null,
        chave: licenca?.chave || null,
      },
    })

    if (error) throw new Error('Falha no envio do logo: ' + error.message)
    const publicUrl = (data as any)?.publicUrl
    if (!publicUrl) {
      const serverErr = (data as any)?.error
      throw new Error('Falha no envio do logo: ' + (serverErr || 'resposta inválida do servidor'))
    }

    db.prepare('INSERT OR REPLACE INTO configuracoes (chave, valor) VALUES (?, ?)').run('loja_logo_url', publicUrl)

    return publicUrl
  })

  ipcMain.handle('config:backup', async (_, destPath: string) => {
    // O backup online do SQLite inclui as alterações ainda presentes no WAL.
    if (!/\.zip$/i.test(destPath)) {
      await getDb().backup(destPath)
      return true
    }

    const destino = path.resolve(destPath)
    const pastaTemporaria = fs.mkdtempSync(path.join(path.dirname(destino), '.depgest-backup-'))
    const dbCopy = path.join(pastaTemporaria, path.basename(destino).replace(/\.zip$/i, '.db'))
    const zipTemporario = path.join(pastaTemporaria, 'backup.zip')
    let copiaPronta = false
    let zipPublicado = false

    try {
      await getDb().backup(dbCopy)
      copiaPronta = true

      execFileSync('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-Command',
        "$ErrorActionPreference = 'Stop'; " +
          'Compress-Archive -LiteralPath $env:DEPGEST_BACKUP_DB -DestinationPath $env:DEPGEST_BACKUP_ZIP; ' +
          'Add-Type -AssemblyName System.IO.Compression.FileSystem; ' +
          '$zip = [System.IO.Compression.ZipFile]::OpenRead($env:DEPGEST_BACKUP_ZIP); ' +
          'try { ' +
          '  $db = Get-Item -LiteralPath $env:DEPGEST_BACKUP_DB; ' +
          '  $entry = $zip.GetEntry($db.Name); ' +
          "  if ($null -eq $entry -or $entry.Length -ne $db.Length) { throw 'Cópia SQLite incompleta no ZIP.' } " +
          '} finally { $zip.Dispose() }',
      ], { env: { ...process.env, DEPGEST_BACKUP_DB: dbCopy, DEPGEST_BACKUP_ZIP: zipTemporario } })

      fs.renameSync(zipTemporario, destino)
      zipPublicado = true
      return true
    } catch (error) {
      if (!copiaPronta) throw error
      console.error('Falha ao criar o backup ZIP:', error)
      throw new Error(`Não foi possível criar o backup ZIP. A cópia SQLite foi preservada em ${dbCopy}\nDepois de recuperar a cópia .db, você pode apagar esta pasta temporária.`)
    } finally {
      try {
        fs.rmSync(zipTemporario, { force: true })
        if (!copiaPronta || zipPublicado) {
          fs.rmSync(dbCopy, { force: true })
          fs.rmdirSync(pastaTemporaria)
        }
      } catch (error) {
        console.warn('Falha ao limpar os arquivos temporários do backup:', error)
      }
    }
  })

  ipcMain.handle('config:restore', async (_, srcPath: string) => {
    if (restoring) return { ok: false, error: 'Já existe uma restauração em andamento.' }
    restoring = true
    const userDataPath = app.getPath('userData')
    const dbPath = path.join(userDataPath, 'depgest.db')
    let tmpDir: string | undefined
    try {
      if (!fs.existsSync(srcPath)) return { ok: false, error: 'Arquivo de backup não encontrado.' }
      tmpDir = fs.mkdtempSync(path.join(userDataPath, '_restore-'))
      let dbToRestore = srcPath
      if (srcPath.toLowerCase().endsWith('.zip')) {
        const src = srcPath.replace(/'/g, "''")
        const dest = tmpDir.replace(/'/g, "''")
        try {
          execFileSync('powershell.exe', [
            '-NoProfile', '-NonInteractive', '-Command',
            "$ErrorActionPreference = 'Stop'; Add-Type -AssemblyName System.IO.Compression.FileSystem; " +
              `[System.IO.Compression.ZipFile]::ExtractToDirectory('${src}', '${dest}')`,
          ])
        } catch {
          return { ok: false, error: 'Falha ao extrair o backup (.zip).' }
        }
        const dbFile = fs.readdirSync(tmpDir).find(file => file.toLowerCase().endsWith('.db'))
        if (!dbFile) return { ok: false, error: 'Nenhum arquivo .db foi encontrado no backup.' }
        dbToRestore = path.join(tmpDir, dbFile)
      }

      await restoreDatabase(dbPath, dbToRestore, path.join(tmpDir, 'restored.sqlite'))
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      return { ok: false, error: `Restauração interrompida. ${reason}` }
    } finally {
      restoring = false
      if (tmpDir) {
        try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch (error) {
          console.warn('Falha ao limpar os arquivos temporários da restauração', error)
        }
      }
    }

    // Reinicia o app para carregar o banco restaurado
    app.relaunch()
    app.exit(0)
    return { ok: true }
  })
}
