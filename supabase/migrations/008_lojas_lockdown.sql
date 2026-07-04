-- ============================================================
-- Fechamento de escrita em `lojas` para anon
-- Prioridade: CRÍTICO
--
-- Pré-requisito OBRIGATÓRIO (já feito neste commit):
--   - Edge Function `salvar-loja` deployada e funcionando
--   - electron/ipc/config.ts:config:save-loja chamando a function
--     em vez de fazer INSERT/UPDATE direto em `lojas`
--
-- Motivo: auditoria + dado real do advisor de segurança do Supabase confirmaram
-- que as policies `lojas_insert_anon` e `lojas_update_anon` só checavam se a
-- LOJA DE DESTINO tinha uma licença ativa (`EXISTS (SELECT 1 FROM licencas WHERE
-- licencas.id = lojas.licenca_id AND licencas.ativa = true)`) — não se o
-- chamador era dono dela. Como praticamente toda loja real tem licença ativa,
-- isso liberava reescrever/criar loja de qualquer um via REST direto,
-- sem passar pelas Edge Functions.
--
-- O que este arquivo faz:
--   Remove as policies de INSERT/UPDATE para anon em `lojas`. Mantém apenas a
--   leitura pública (necessária para o cardápio online exibir dados da loja).
--   Escrita passa a existir só via service_role (Edge Function `salvar-loja`).
-- ============================================================

DROP POLICY IF EXISTS "lojas_insert_anon" ON lojas;
DROP POLICY IF EXISTS "lojas_update_anon" ON lojas;

-- Consolida as duas policies de SELECT redundantes em uma só (mantém leitura pública)
DROP POLICY IF EXISTS "lojas_public_read" ON lojas;
DROP POLICY IF EXISTS "lojas_select_publico" ON lojas;
CREATE POLICY "lojas_select_publico"
  ON lojas
  FOR SELECT
  TO public
  USING (true);

-- Verificar resultado (só deve sobrar a policy de SELECT acima):
-- SELECT policyname, cmd, roles FROM pg_policies WHERE tablename = 'lojas';
--
-- Testar com a anon key real (UPDATE deve falhar com RLS, SELECT deve continuar ok):
-- curl -X PATCH "https://vxrhlljvjqdbpfngpzro.supabase.co/rest/v1/lojas?id=eq.<UUID_REAL>" -H "apikey: <ANON_KEY>" -H "Authorization: Bearer <ANON_KEY>" -H "Content-Type: application/json" -d '{"nome":"teste"}'
