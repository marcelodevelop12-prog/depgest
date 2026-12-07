import { ipcMain } from 'electron'
import crypto from 'crypto'
import os from 'os'
import { getDb } from '../database'
import { supabase as supabaseAnon } from '../lib/supabase'

const CARENCIA_DIAS = 3

// Avalia a carência offline quando não foi possível validar online.
function avaliarCarencia(lic: any) {
  const ref = lic?.ativa && (lic.ultima_validacao || lic.data_ativacao)
  const refMs = ref ? Date.parse(ref) : NaN
  if (!isNaN(refMs)) {
    const dias = (Date.now() - refMs) / 86400000
    if (dias <= CARENCIA_DIAS) return { liberado: true, offline: true }
  }
  return { liberado: false, motivo: 'Conecte à internet para validar sua licença.' }
}

function getMachineId(): string {
  const hostname = os.hostname()
  const cpus = os.cpus()[0]?.model || ''
  const platform = os.platform()
  const raw = `${hostname}-${cpus}-${platform}-${os.arch()}`
  return crypto.createHash('sha256').update(raw).digest('hex')
}

export function registerLicenseHandlers() {
  ipcMain.handle('licenca:get-machine-id', () => getMachineId())

  ipcMain.handle('licenca:get', () => {
    const db = getDb()
    return db.prepare('SELECT * FROM licenca LIMIT 1').get()
  })

  ipcMain.handle('licenca:verificar', async (_, chave: string) => {
    const chaveFormatada = chave.toUpperCase().trim()

    // Valida formato DEP-XXXX-XXXX-XXXX
    if (!/^DEP-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(chaveFormatada)) {
      return { ok: false, erro: 'Formato de chave inválido. Use DEP-XXXX-XXXX-XXXX' }
    }

    try {
      const machineId = getMachineId()

      // A leitura/escrita em `licencas` acontece na Edge Function (service_role no
      // servidor) — a tabela fica 100% fechada por RLS para anon/authenticated.
      const { data: resp, error: fnError } = await supabaseAnon.functions.invoke('verificar-licenca', {
        body: { chave: chaveFormatada, machine_id: machineId },
      })

      if (fnError) {
        return { ok: false, erro: 'Erro ao conectar com servidor de licenças. Verifique sua internet.' }
      }
      if (!resp?.ok) {
        return { ok: false, erro: resp?.erro || 'Chave não encontrada ou inválida' }
      }

      const data = resp.licenca

      // Salva localmente
      const db = getDb()
      db.prepare(`
        INSERT OR REPLACE INTO licenca
        (id, chave, machine_id, nome_titular, cnpj, ativa, data_ativacao, data_expiracao, supabase_loja_id, ultima_validacao)
        VALUES (1, ?, ?, ?, ?, 1, ?, ?, ?, ?)
      `).run(
        chaveFormatada,
        machineId,
        data.nome_titular || '',
        data.cnpj || '',
        data.data_ativacao || new Date().toISOString(),
        data.data_expiracao || null,
        data.lojas?.[0]?.id || null,
        new Date().toISOString()
      )

      return { ok: true, licenca: data }
    } catch (err) {
      return { ok: false, erro: 'Erro ao conectar com servidor de licenças. Verifique sua internet.' }
    }
  })

  // Heartbeat do protetor: revalida a licença no servidor.
  // Retorna { liberado, motivo? }. Chamado ao abrir o app e a cada 4h.
  ipcMain.handle('licenca:validar', async () => {
    const db = getDb()
    const lic = db.prepare('SELECT * FROM licenca LIMIT 1').get() as any
    if (!lic || !lic.chave) return { liberado: false, motivo: 'Nenhuma licença ativa.' }

    const machineId = getMachineId()
    if (lic.machine_id && lic.machine_id !== machineId) {
      return { liberado: false, motivo: 'Valide a chave novamente neste computador.' }
    }

    try {
      const { data, error } = await supabaseAnon.functions.invoke('validar-licenca', {
        body: { chave: lic.chave, machine_id: machineId },
      })
      if (error) throw error

      const status = (data as any)?.status

      if (status === 'bloqueada' || status === 'maquina_invalida') {
        db.prepare('UPDATE licenca SET ativa = 0 WHERE id = ? AND chave = ? AND machine_id = ?')
          .run(lic.id, lic.chave, lic.machine_id)
        return {
          liberado: false,
          bloqueada: true,
          motivo: (data as any)?.motivo || 'Licença bloqueada. Entre em contato com o suporte DepGest.',
        }
      }

      if (status === 'ok') {
        const atualizada = db.prepare('UPDATE licenca SET ativa = 1, ultima_validacao = ? WHERE id = ? AND chave = ? AND machine_id = ?')
          .run(new Date().toISOString(), lic.id, lic.chave, lic.machine_id)
        return atualizada.changes === 1
          ? { liberado: true }
          : { liberado: false, motivo: 'A licença mudou durante a consulta. Valide a chave novamente.' }
      }

      // Resposta indeterminada (ex.: erro temporário do servidor) → aplica carência.
      return avaliarCarencia(lic)
    } catch {
      // Sem internet / função inacessível → carência offline.
      return avaliarCarencia(lic)
    }
  })
}
