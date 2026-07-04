// Edge Function: salvar-loja
// Substitui o INSERT/UPDATE direto que o Electron fazia em `lojas` sob a anon key
// (que dependia de policies `lojas_insert_anon`/`lojas_update_anon` cuja condição
// só checava se a LOJA DE DESTINO tinha uma licença ativa — não se o chamador era
// dono dela. Isso permitia reescrever qualquer loja alheia via REST direto).
//
// Aqui o licenca_id nunca vem do cliente: é sempre resolvido no servidor a partir
// da `chave`, com service_role. `lojas` pode ficar 100% fechada para
// INSERT/UPDATE de anon — ver supabase/migrations/008_lojas_lockdown.sql.
//
// Request (POST): { chave: string, lojaId?: string, payload: {...campos da loja} }
// Response:
//   { ok: true, lojaId: string, updated?: {...} }
//   { ok: false, erro: string }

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

const CAMPOS_PERMITIDOS = [
  'nome', 'codigo', 'cnpj', 'telefone', 'endereco', 'chave_pix', 'logo_url',
  'taxa_entrega', 'pedido_minimo', 'raio_entrega_km', 'cardapio_ativo',
  'horario_funcionamento', 'tempo_entrega', 'tempo_retirada', 'formas_pagamento',
]

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors })
  if (req.method !== 'POST') return json({ ok: false, erro: 'Método não permitido' }, 405)

  try {
    const { chave, lojaId, payload } = await req.json()
    if (!chave || typeof chave !== 'string') return json({ ok: false, erro: 'Chave de licença ausente' }, 401)
    if (!payload || typeof payload !== 'object') return json({ ok: false, erro: 'Dados da loja ausentes' }, 400)

    const chaveFmt = chave.toUpperCase().trim()

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
    )

    const { data: licenca, error: licErr } = await supabase
      .from('licencas')
      .select('id, ativa, bloqueada')
      .eq('chave', chaveFmt)
      .single()

    if (licErr || !licenca || !licenca.ativa || licenca.bloqueada) {
      return json({ ok: false, erro: 'Licença inválida ou bloqueada' }, 401)
    }

    // Só repassa campos conhecidos — o payload nunca inclui licenca_id (sempre
    // resolvido acima, nunca aceito do cliente).
    const dadosLimpos: Record<string, unknown> = {}
    for (const campo of CAMPOS_PERMITIDOS) {
      if (payload[campo] !== undefined) dadosLimpos[campo] = payload[campo]
    }

    if (lojaId) {
      // Loja já existe: confirma que pertence a ESTA licença antes de atualizar.
      const { data: loja, error: lojaErr } = await supabase
        .from('lojas')
        .select('id')
        .eq('id', lojaId)
        .eq('licenca_id', licenca.id)
        .maybeSingle()

      if (lojaErr || !loja) {
        return json({ ok: false, erro: 'Esta licença não tem permissão sobre essa loja' }, 403)
      }

      const { data: updated, error } = await supabase
        .from('lojas')
        .update(dadosLimpos)
        .eq('id', lojaId)
        .select('tempo_entrega,tempo_retirada,formas_pagamento,taxa_entrega,cardapio_ativo')
        .single()

      if (error) return json({ ok: false, erro: error.message }, 500)
      return json({ ok: true, lojaId, updated })
    }

    // Primeira vez: cria a loja vinculada à licença resolvida no servidor.
    const { data: inserted, error } = await supabase
      .from('lojas')
      .insert({ ...dadosLimpos, licenca_id: licenca.id })
      .select('id')
      .single()

    if (error) return json({ ok: false, erro: error.message }, 500)
    return json({ ok: true, lojaId: inserted.id })
  } catch (e) {
    return json({ ok: false, erro: (e as Error)?.message || 'Erro ao salvar loja' }, 500)
  }
})
