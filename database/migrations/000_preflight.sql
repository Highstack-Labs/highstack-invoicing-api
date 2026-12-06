-- =============================================================================
-- 000_preflight.sql  —  Solo lectura.
-- Ejecutar ANTES de 001_multitenant.sql. Cualquier fila devuelta en los bloques
-- 1 a 4 hará que la migración se detenga: hay que corregir esos datos primero.
-- =============================================================================

\echo '1) Emisores sin tenant (asigne tenant_id)'
SELECT id, ruc, razon_social FROM public.emisores WHERE tenant_id IS NULL;

\echo '2) RUC registrados mas de una vez (deje un solo emisor por RUC)'
SELECT ruc, count(*) AS veces, array_agg(id) AS emisor_ids,
       array_agg(tenant_id) AS tenant_ids
FROM public.emisores GROUP BY ruc HAVING count(*) > 1;

\echo '3) Secuenciales duplicados en comprobantes vigentes'
SELECT punto_emision_id, tipo_comprobante, ambiente, secuencial,
       count(*) AS veces, array_agg(clave_acceso) AS claves
FROM public.comprobantes
WHERE estado IS NULL
   OR estado NOT IN ('DEVUELTA', 'RECHAZADO', 'NO AUTORIZADO', 'ANULADO')
GROUP BY 1, 2, 3, 4 HAVING count(*) > 1;

\echo '4) Comprobantes cuyo punto de emision pertenece a otro emisor'
SELECT c.id, c.clave_acceso, c.emisor_id, es.emisor_id AS emisor_del_punto
FROM public.comprobantes c
JOIN public.puntos_emision pe ON pe.id = c.punto_emision_id
JOIN public.establecimientos es ON es.id = pe.establecimiento_id
WHERE es.emisor_id <> c.emisor_id;

\echo '5) Informativo: webhooks sin tenant ni emisor (la migracion los desactiva)'
SELECT id, nombre, url, activo FROM public.webhook_configs
WHERE tenant_id IS NULL AND emisor_id IS NULL;

\echo '6) Informativo: usuarios no SUPERADMIN sin tenant (quedaran sin acceso a datos)'
SELECT id, email, rol FROM public.usuarios
WHERE tenant_id IS NULL AND rol <> 'SUPERADMIN';
