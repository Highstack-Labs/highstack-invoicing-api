-- Desactiva Row Level Security (recuerde poner DB_RLS_ENABLED=false).
BEGIN;

DO $$
DECLARE t record;
BEGIN
  FOR t IN SELECT tablename FROM pg_policies
           WHERE schemaname = 'public' AND policyname = 'tenant_isolation'
  LOOP
    EXECUTE format('DROP POLICY tenant_isolation ON public.%I', t.tablename);
    EXECUTE format('ALTER TABLE public.%I NO FORCE ROW LEVEL SECURITY', t.tablename);
    EXECUTE format('ALTER TABLE public.%I DISABLE ROW LEVEL SECURITY', t.tablename);
  END LOOP;
END $$;

COMMIT;
