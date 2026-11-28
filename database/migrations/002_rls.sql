-- =============================================================================
-- 002_rls.sql  —  OPCIONAL (recomendado en producción).
-- Row Level Security: PostgreSQL impide ver o escribir filas de otro tenant
-- aunque una consulta de la aplicación olvide el filtro.
--
-- Requisitos:
--   1. 001_multitenant.sql aplicado.
--   2. La aplicación debe conectarse con un rol SIN superusuario y SIN BYPASSRLS
--      (PostgreSQL ignora RLS para esos roles). Ejemplo:
--
--        CREATE ROLE facturacion_app LOGIN PASSWORD '<secreto>'
--          NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
--        GRANT USAGE ON SCHEMA public, extensions TO facturacion_app;
--        GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO facturacion_app;
--        GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO facturacion_app;
--        GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public, extensions TO facturacion_app;
--
--   3. DB_RLS_ENABLED=true en la aplicación (se niega a arrancar si el rol o las
--      políticas no son correctos).
--
-- Para revertir: 003_rls_rollback.sql
-- =============================================================================
BEGIN;

CREATE OR REPLACE FUNCTION public.app_tenant_id() RETURNS uuid
LANGUAGE sql STABLE AS
$$ SELECT NULLIF(current_setting('app.tenant_id', true), '')::uuid $$;

CREATE OR REPLACE FUNCTION public.app_bypass_rls() RETURNS boolean
LANGUAGE sql STABLE AS
$$ SELECT COALESCE(current_setting('app.bypass_rls', true), '') = 'on' $$;

DO $$
DECLARE
  politica record;
BEGIN
  FOR politica IN
    SELECT * FROM (VALUES
      -- Tablas con tenant propio
      ('emisores',        'tenant_id = public.app_tenant_id()'),
      ('comprobantes',    'tenant_id = public.app_tenant_id()'),
      ('webhook_configs', 'tenant_id = public.app_tenant_id()'),
      ('idempotencia',    'tenant_id = public.app_tenant_id()'),
      -- Tablas hijas: visibles solo si su padre lo es
      ('establecimientos',        'EXISTS (SELECT 1 FROM public.emisores p WHERE p.id = establecimientos.emisor_id)'),
      ('puntos_emision',          'EXISTS (SELECT 1 FROM public.establecimientos p WHERE p.id = puntos_emision.establecimiento_id)'),
      ('secuenciales',            'EXISTS (SELECT 1 FROM public.puntos_emision p WHERE p.id = secuenciales.punto_emision_id)'),
      ('comprobante_detalles',    'EXISTS (SELECT 1 FROM public.comprobantes p WHERE p.id = comprobante_detalles.comprobante_id)'),
      ('comprobante_totales',     'EXISTS (SELECT 1 FROM public.comprobantes p WHERE p.id = comprobante_totales.comprobante_id)'),
      ('comprobante_pagos',       'EXISTS (SELECT 1 FROM public.comprobantes p WHERE p.id = comprobante_pagos.comprobante_id)'),
      ('comprobante_retenciones', 'EXISTS (SELECT 1 FROM public.comprobantes p WHERE p.id = comprobante_retenciones.comprobante_id)'),
      ('comprobante_xmls',        'EXISTS (SELECT 1 FROM public.comprobantes p WHERE p.id = comprobante_xmls.comprobante_id)'),
      ('info_adicional',          'EXISTS (SELECT 1 FROM public.comprobantes p WHERE p.id = info_adicional.comprobante_id)'),
      ('guia_destinatarios',      'EXISTS (SELECT 1 FROM public.comprobantes p WHERE p.id = guia_destinatarios.comprobante_id)'),
      ('motivos_nota_debito',     'EXISTS (SELECT 1 FROM public.comprobantes p WHERE p.id = motivos_nota_debito.comprobante_id)'),
      ('comprobante_impuestos',   'EXISTS (SELECT 1 FROM public.comprobante_detalles p WHERE p.id = comprobante_impuestos.comprobante_detalle_id)'),
      ('detalles_adicionales',    'EXISTS (SELECT 1 FROM public.comprobante_detalles p WHERE p.id = detalles_adicionales.comprobante_detalle_id)'),
      ('guia_detalles',           'EXISTS (SELECT 1 FROM public.guia_destinatarios p WHERE p.id = guia_detalles.destinatario_id)'),
      ('anulacion_solicitudes',   'EXISTS (SELECT 1 FROM public.comprobantes p WHERE p.clave_acceso = anulacion_solicitudes.comprobante_clave_acceso)'),
      ('webhook_logs',            'EXISTS (SELECT 1 FROM public.webhook_configs p WHERE p.id = webhook_logs.config_id)')
    ) AS t(tabla, condicion)
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', politica.tabla);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', politica.tabla);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON public.%I', politica.tabla);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON public.%I USING (public.app_bypass_rls() OR %s) WITH CHECK (public.app_bypass_rls() OR %s)',
      politica.tabla, politica.condicion, politica.condicion);
  END LOOP;
END $$;

COMMIT;
