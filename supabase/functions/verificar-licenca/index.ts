// Edge Function: verificar-licenca
// Substitui o SELECT direto que o Electron fazia em `licencas` (que dependia de
// uma policy de RLS aberta para anon). A partir de agora, TODA leitura/escrita em
// `licencas` durante a ativação passa por aqui, usando a service_role NO SERVIDOR.
// A tabela `licencas` pode ficar 100% fechada para anon/authenticated (RLS sem
// nenhuma policy) — ver supabase/migrations/007_licencas_lockdown.sql.
//
// Request (POST): { chave: string, machine_id: string }
// Response:
//   { ok: true, licenca: {...} }
//   { ok: false, erro: string }
//
// Deploy:
//   supabase functions deploy verificar-licenca --project-ref vxrhlljvjqdbpfngpzro

import { createClient } from 'jsr:@supabase/supabase-js@2'

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, 'Content-Type': 'application/json' },
  })
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors })
  if (req.method !== 'POST') return json({ ok: false, erro: 'Método não permitido' }, 405)

  try {
    const { chave, machine_id } = await req.json()
    if (!chave || typeof chave !== 'string') return json({ ok: false, erro: 'Chave ausente' }, 400)

    const chaveFmt = chave.toUpperCase().trim()
    if (!/^DEP-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(chaveFmt)) {
      return json({ ok: false, erro: 'Formato de chave inválido. Use DEP-XXXX-XXXX-XXXX' })
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
    )

    const { data, error } = await supabase
      .from('licencas')
      .select('*, lojas(*)')
      .eq('chave', chaveFmt)
      .single()

    if (error || !data) {
      return json({ ok: false, erro: 'Chave não encontrada ou inválida' })
    }
    if (!data.ativa) {
      return json({ ok: false, erro: 'Esta licença está desativada' })
    }
    if (data.bloqueada) {
      return json({ ok: false, erro: data.motivo_bloqueio || 'Licença bloqueada. Entre em contato com o suporte DepGest.' })
    }
    if (data.data_expiracao && new Date(data.data_expiracao) < new Date()) {
      return json({ ok: false, erro: 'Licença expirada' })
    }
    if (data.machine_id && machine_id && data.machine_id !== machine_id) {
      return json({ ok: false, erro: 'Esta chave já está ativada em outro computador' })
    }

    // Primeira ativação: grava o machine_id no servidor (com service_role).
    if (!data.machine_id && machine_id) {
      await supabase
        .from('licencas')
        .update({ machine_id, data_ativacao: new Date().toISOString() })
        .eq('id', data.id)
      data.machine_id = machine_id
      data.data_ativacao = new Date().toISOString()
    }

    return json({ ok: true, licenca: data })
  } catch (e) {
    return json({ ok: false, erro: (e as Error)?.message || 'Erro ao validar licença' }, 500)
  }
})
