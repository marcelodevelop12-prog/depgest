import { createClient } from 'jsr:@supabase/supabase-js@2'

function json(body: { sincronizado: true } | { erro: string }, status = 200): Response {
  return Response.json(body, { status })
}

Deno.serve(async (req: Request) => {
  if (req.method !== 'POST') return json({ erro: 'Método não permitido.' }, 405)

  const entrada = await req.json().catch(() => null)
  const chave = typeof entrada?.chave === 'string' ? entrada.chave.trim().toUpperCase() : ''
  const idValido = (id: unknown) => typeof id === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)
  if (!chave) return json({ erro: 'Chave de licença ausente.' }, 401)
  if (!idValido(entrada?.lojaId) || !idValido(entrada?.pedidoOnlineId)) {
    return json({ erro: 'Loja ou pedido inválido.' }, 400)
  }

  const supabase = createClient(
    Deno.env.get('SUPABASE_URL')!,
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
  )
  const { data: licenca, error: erroLicenca } = await supabase.from('licencas')
    .select('id, ativa, bloqueada')
    .eq('chave', chave)
    .maybeSingle()
  if (erroLicenca) return json({ erro: 'Não foi possível validar a licença.' }, 500)
  if (!licenca?.ativa || licenca.bloqueada) return json({ erro: 'Licença inválida ou bloqueada.' }, 401)

  const { data: loja, error: erroLoja } = await supabase.from('lojas')
    .select('id')
    .eq('id', entrada.lojaId)
    .eq('licenca_id', licenca.id)
    .maybeSingle()
  if (erroLoja) return json({ erro: 'Não foi possível validar a loja.' }, 500)
  if (!loja) return json({ erro: 'Esta licença não tem acesso à loja.' }, 403)

  const { data: pedido, error: erroPedido } = await supabase.from('pedidos_online')
    .update({ sincronizado: true })
    .eq('id', entrada.pedidoOnlineId)
    .eq('loja_id', loja.id)
    .select('sincronizado')
    .maybeSingle()
  if (erroPedido) return json({ erro: 'Não foi possível marcar o pedido como sincronizado.' }, 500)
  if (!pedido) return json({ erro: 'Pedido não encontrado nesta loja.' }, 404)
  if (pedido.sincronizado !== true) return json({ erro: 'A sincronização não foi confirmada.' }, 500)

  return json({ sincronizado: true })
})
