-- =============================================================================
-- 001_multitenant.sql  —  Aislamiento multitenant en el esquema.
-- Requiere database/init.sql aplicado. Es transaccional (todo o nada) y se puede
-- ejecutar más de una vez.
--
--   psql -v ON_ERROR_STOP=1 -d <bd> -f database/migrations/001_multitenant.sql
-- =============================================================================
BEGIN;

-- ─── 0. Verificaciones previas: detener antes de tocar datos inconsistentes ──
DO $$
DECLARE detalle text;
BEGIN
  SELECT string_agg(format('%s (RUC %s)', id, ruc), ', ') INTO detalle
  FROM public.emisores WHERE tenant_id IS NULL;
  IF detalle IS NOT NULL THEN
    RAISE EXCEPTION 'Migración detenida: hay emisores sin tenant: %. Asigne tenant_id y vuelva a ejecutar.', detalle;
  END IF;

  SELECT string_agg(ruc, ', ') INTO detalle FROM (
    SELECT ruc FROM public.emisores GROUP BY ruc HAVING count(*) > 1
  ) d;
  IF detalle IS NOT NULL THEN
    RAISE EXCEPTION 'Migración detenida: RUC registrados más de una vez: %. Debe existir un solo emisor por RUC.', detalle;
  END IF;

  SELECT string_agg(format('%s/%s/%s/%s', punto_emision_id, tipo_comprobante, ambiente, secuencial), ', ')
    INTO detalle FROM (
    SELECT punto_emision_id, tipo_comprobante, ambiente, secuencial
    FROM public.comprobantes
    WHERE estado IS NULL
       OR estado NOT IN ('DEVUELTA', 'RECHAZADO', 'NO AUTORIZADO', 'ANULADO')
    GROUP BY 1, 2, 3, 4 HAVING count(*) > 1
  ) d;
  IF detalle IS NOT NULL THEN
    RAISE EXCEPTION 'Migración detenida: secuenciales duplicados (punto/tipo/ambiente/secuencial): %', detalle;
  END IF;

  SELECT string_agg(c.id::text, ', ') INTO detalle
  FROM public.comprobantes c
  JOIN public.puntos_emision pe ON pe.id = c.punto_emision_id
  JOIN public.establecimientos es ON es.id = pe.establecimiento_id
  WHERE es.emisor_id <> c.emisor_id;
  IF detalle IS NOT NULL THEN
    RAISE EXCEPTION 'Migración detenida: comprobantes con punto de emisión de otro emisor: %', detalle;
  END IF;
END $$;

-- ─── 1. Emisores: tenant obligatorio y RUC único en toda la plataforma ───────
ALTER TABLE public.emisores ALTER COLUMN tenant_id SET NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'emisores_ruc_key') THEN
    ALTER TABLE public.emisores ADD CONSTRAINT emisores_ruc_key UNIQUE (ruc);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'emisores_id_tenant_key') THEN
    ALTER TABLE public.emisores ADD CONSTRAINT emisores_id_tenant_key UNIQUE (id, tenant_id);
  END IF;
END $$;

-- ─── 2. Comprobantes: tenant propio, consistente con su emisor ───────────────
ALTER TABLE public.comprobantes ADD COLUMN IF NOT EXISTS tenant_id uuid;

UPDATE public.comprobantes c
SET tenant_id = e.tenant_id
FROM public.emisores e
WHERE c.emisor_id = e.id AND c.tenant_id IS NULL;

ALTER TABLE public.comprobantes ALTER COLUMN tenant_id SET NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'comprobantes_emisor_tenant_fkey') THEN
    ALTER TABLE public.comprobantes
      ADD CONSTRAINT comprobantes_emisor_tenant_fkey
      FOREIGN KEY (emisor_id, tenant_id)
      REFERENCES public.emisores (id, tenant_id) ON DELETE CASCADE;
  END IF;
END $$;

-- El tenant se deriva del emisor; el punto de emisión debe ser del mismo emisor.
CREATE OR REPLACE FUNCTION public.comprobantes_asignar_tenant()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE tenant_del_emisor uuid;
BEGIN
  SELECT tenant_id INTO tenant_del_emisor
  FROM public.emisores WHERE id = NEW.emisor_id;

  IF tenant_del_emisor IS NULL THEN
    RAISE EXCEPTION 'El emisor % no existe o no es accesible', NEW.emisor_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;

  IF NEW.tenant_id IS NULL THEN
    NEW.tenant_id := tenant_del_emisor;
  ELSIF NEW.tenant_id <> tenant_del_emisor THEN
    RAISE EXCEPTION 'El tenant del comprobante no coincide con el de su emisor'
      USING ERRCODE = 'check_violation';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.puntos_emision pe
    JOIN public.establecimientos es ON es.id = pe.establecimiento_id
    WHERE pe.id = NEW.punto_emision_id AND es.emisor_id = NEW.emisor_id
  ) THEN
    RAISE EXCEPTION 'El punto de emisión % no pertenece al emisor %',
      NEW.punto_emision_id, NEW.emisor_id USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_comprobantes_tenant ON public.comprobantes;
CREATE TRIGGER trg_comprobantes_tenant
  BEFORE INSERT OR UPDATE OF emisor_id, punto_emision_id, tenant_id
  ON public.comprobantes
  FOR EACH ROW EXECUTE FUNCTION public.comprobantes_asignar_tenant();

-- Un número de comprobante solo puede estar vigente una vez. Los rechazados o
-- anulados liberan el número (el SRI permite reutilizarlo).
CREATE UNIQUE INDEX IF NOT EXISTS uq_comprobantes_secuencial_vigente
  ON public.comprobantes (punto_emision_id, tipo_comprobante, ambiente, secuencial)
  WHERE (estado IS NULL
         OR estado NOT IN ('DEVUELTA', 'RECHAZADO', 'NO AUTORIZADO', 'ANULADO'));

CREATE INDEX IF NOT EXISTS idx_comprobantes_tenant_fecha
  ON public.comprobantes (tenant_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_comprobantes_referencia_externa
  ON public.comprobantes (tenant_id, tipo_sistema_externo, id_referencia_externa)
  WHERE id_referencia_externa IS NOT NULL;

-- ─── 3. Webhooks: siempre ligados al tenant de su emisor ─────────────────────
UPDATE public.webhook_configs w
SET tenant_id = e.tenant_id
FROM public.emisores e
WHERE w.emisor_id = e.id AND w.tenant_id IS DISTINCT FROM e.tenant_id;

DO $$
DECLARE desactivados integer;
BEGIN
  -- Solo la primera vez: un webhook sin tenant recibe eventos de TODOS los
  -- tenants, así que se desactiva hasta que un SUPERADMIN lo revise.
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'webhook_configs_emisor_tenant_fkey') THEN
    UPDATE public.webhook_configs SET activo = false, updated_at = now()
    WHERE tenant_id IS NULL AND activo;
    GET DIAGNOSTICS desactivados = ROW_COUNT;
    IF desactivados > 0 THEN
      RAISE NOTICE 'Se desactivaron % webhook(s) sin tenant. Revíselos antes de reactivarlos.', desactivados;
    END IF;

    ALTER TABLE public.webhook_configs
      ADD CONSTRAINT webhook_configs_emisor_requiere_tenant
      CHECK (emisor_id IS NULL OR tenant_id IS NOT NULL);
    ALTER TABLE public.webhook_configs
      ADD CONSTRAINT webhook_configs_emisor_tenant_fkey
      FOREIGN KEY (emisor_id, tenant_id)
      REFERENCES public.emisores (id, tenant_id) ON DELETE CASCADE;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_webhook_configs_tenant
  ON public.webhook_configs (tenant_id);

-- ─── 4. Idempotencia de emisiones ────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.idempotencia (
  tenant_id    uuid         NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  clave        varchar(128) NOT NULL,
  operacion    varchar(40)  NOT NULL,
  request_hash char(64)     NOT NULL,
  referencia   varchar(250),
  estado       varchar(20)  NOT NULL DEFAULT 'EN_PROCESO'
               CHECK (estado IN ('EN_PROCESO', 'COMPLETADO', 'INCIERTO')),
  clave_acceso varchar(49),
  respuesta    jsonb,
  created_at   timestamptz  NOT NULL DEFAULT now(),
  updated_at   timestamptz  NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, clave)
);

-- Un mismo origen (p. ej. un pago) no puede tener dos emisiones vivas.
CREATE UNIQUE INDEX IF NOT EXISTS uq_idempotencia_referencia
  ON public.idempotencia (tenant_id, referencia)
  WHERE referencia IS NOT NULL;

COMMIT;
