-- ============================================================
-- Fechamento definitivo de `licencas` para anon/authenticated
-- Prioridade: CRÍTICO
--
-- Pré-requisito OBRIGATÓRIO (já feito neste commit):
--   - Edge Function `verificar-licenca` deployada e funcionando
--   - electron/ipc/licenca.ts:licenca:verificar chamando a function
--     em vez de fazer SELECT direto em `licencas`
--
-- Motivo: auditoria encontrou (e confirmou ao vivo, com a anon key real) que:
--   1. SELECT * em licencas estava aberto pra qualquer um (migração 001/005 nunca
--      chegou a ser aplicada em produção, pois o build de produção real não tem a
--      service_role e dependia desse SELECT pra ativação funcionar).
--   2. Existia também uma policy de UPDATE aberta para anon (não documentada em
--      nenhuma migração anterior — provavelmente criada manualmente no Dashboard),
--      confirmada com PATCH real setando bloqueada=true numa licença de teste.
--
-- O que este arquivo faz:
--   Remove TODAS as policies de `licencas`, sem recriar nenhuma. Com RLS ativo e
--   zero policies, anon/authenticated não leem nem escrevem mais nada na tabela.
--   Apenas service_role (usado pelas Edge Functions) continua acessando — RLS não
--   se aplica a service_role.
-- ============================================================

ALTER TABLE licencas ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT policyname
    FROM pg_policies
    WHERE tablename = 'licencas' AND schemaname = 'public'
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON licencas', r.policyname);
  END LOOP;
END $$;

-- Verificar resultado (deve retornar 0 linhas):
-- SELECT policyname, cmd, roles FROM pg_policies WHERE tablename = 'licencas';
--
-- Testar com a anon key real (deve retornar [] ou 401, nunca dados):
-- curl "https://vxrhlljvjqdbpfngpzro.supabase.co/rest/v1/licencas?select=*" -H "apikey: <ANON_KEY>" -H "Authorization: Bearer <ANON_KEY>"
