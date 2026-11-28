# Facturación multitenant e integración con el sistema clínico

Cada **clínica es un tenant** con el mismo UUID (`tenants.id = Clinic.id`). El
sistema clínico mantiene el login y la sesión; facturación solo confía en un
token de servicio de corta vida y nunca recibe el tenant por el cuerpo, la URL ni
una cabecera.

```
Frontend ──sesión clínica──► API clínico ──token de servicio──► /internal/v1 ──► SRI
                                  ▲                                   │
                                  └────────── webhook firmado ────────┘
```

## 1. Puesta en marcha

### 1.1 Base de datos

Haga una copia de seguridad. Detenga la aplicación y espere a que la cola
`sri-emision` quede vacía: los trabajos encolados con la versión anterior no
llevan tenant y se descartan.

```bash
# En una instalación nueva, primero database/init.sql
psql -d <bd> -f database/migrations/000_preflight.sql              # solo lectura
psql -v ON_ERROR_STOP=1 -d <bd> -f database/migrations/001_multitenant.sql
```

`001` se detiene sin cambiar nada si hay emisores sin tenant, RUC repetidos,
secuenciales duplicados o comprobantes cruzados entre emisores. Además
**desactiva los webhooks sin tenant** (recibían eventos de todos).

`init.sql` crea un superadministrador con una contraseña publicada en el README:
**cámbiela** antes de exponer el servicio.

### 1.2 Row Level Security (recomendado en producción)

```bash
psql -v ON_ERROR_STOP=1 -d <bd> -f database/migrations/002_rls.sql
```

La aplicación debe conectarse con un rol sin superusuario ni `BYPASSRLS` (el SQL
para crearlo está en la cabecera de `002_rls.sql`) y con `DB_RLS_ENABLED=true`.
Si el rol o las políticas no son correctos, **no arranca**. Reversión:
`003_rls_rollback.sql`.

### 1.3 Claves del token de servicio

```bash
openssl genrsa -out billing-service.key 2048      # SOLO en el API clínico
openssl rsa -in billing-service.key -pubout -out billing-service.pub
base64 -w0 billing-service.pub                    # → SERVICE_AUTH_PUBLIC_KEY
```

### 1.4 Variables de entorno

| Variable | Por defecto | Uso |
|---|---|---|
| `SERVICE_AUTH_PUBLIC_KEY` | vacía | PEM o base64. Vacía = API interna cerrada |
| `SERVICE_AUTH_ISSUER` | `medical-api` | `iss` esperado |
| `SERVICE_AUTH_AUDIENCE` | `billing-api` | `aud` esperado |
| `SERVICE_AUTH_MAX_TTL_SECONDS` | `120` | Vida máxima aceptada |
| `DB_RLS_ENABLED` | `false` | Activa RLS |
| `SERVE_PUBLIC_FILES` | `false` | Sirve `/pdfs` e `/images` sin autenticación |

Publique facturación solo en red privada. `/internal/` rechaza peticiones con
cabecera `Origin` (navegador).

## 2. Token de servicio

RS256 o ES256, uno por llamada.

| Claim | Contenido |
|---|---|
| `tid` | `Clinic.id` (UUID) ya validado por `ClinicMembershipGuard` |
| `sub` | id del usuario que actúa (queda en la auditoría) |
| `scope` | arreglo o texto: `billing:read`, `billing:emit`, `billing:void`, `billing:admin` |
| `crole` | opcional, rol en la clínica |
| `iss`, `aud`, `iat`, `exp` | obligatorios; `exp - iat ≤ 120 s` |
| `jti` | opcional, recomendado |

```ts
// API clínico
const token = await this.jwt.signAsync(
  { sub: user.sub, tid: membership.clinicId, crole: membership.role, scope: ['billing:emit'] },
  {
    privateKey: this.config.get('BILLING_PRIVATE_KEY'),
    algorithm: 'RS256',
    issuer: 'medical-api',
    audience: 'billing-api',
    expiresIn: 60,
    jwtid: randomUUID(),
  },
);
```

Pida solo el permiso que necesite la acción. El API clínico decide qué rol de la
clínica puede emitir, anular (`billing:void`) o configurar (`billing:admin`).

## 3. Endpoints (`/internal/v1`)

### 3.1 Alta de una clínica (en este orden)

| Método y ruta | Permiso | Cuerpo |
|---|---|---|
| `PUT /tenant` | admin | `{ nombre }` |
| `PUT /emisores/{ruc}` | admin | `{ razonSocial, direccionMatriz, ambiente: "1"\|"2", nombreComercial?, obligadoContabilidad?, contribuyenteEspecial?, agenteRetencion?, contribuyenteRimpe? }` |
| `POST /emisores/{ruc}/certificado` | admin | multipart: `cert` (.p12), `password` |
| `PUT /emisores/{ruc}/puntos-emision` | admin | `{ establecimiento, puntoEmision, direccionEstablecimiento?, descripcion?, secuencialInicial?: { factura?, notaCredito? } }` |
| `PUT /webhook` | admin | `{ url, eventos?, regenerarSecreto? }` |

`secuencialInicial` es el **último número ya usado** en el sistema anterior;
nunca retrocede un contador. El secreto del webhook solo se devuelve al crearlo
o regenerarlo: guárdelo.

Consultas (`billing:read`): `GET /tenant`, `GET /emisores`,
`GET /emisores/{ruc}/puntos-emision`.

### 3.2 Emitir

`POST /facturas` y `POST /notas-credito` (`billing:emit`), con cabecera
**`Idempotency-Key`** (8–128: letras, números, `. _ : -`).

```jsonc
{
  "referencia": { "tipo": "PATIENT_PAYMENT", "id": "<id del pago>" },
  "fechaEmision": "26/11/2026",
  // rucEmisor, establecimiento y puntoEmision solo si hay más de uno
  "comprador": { "tipoIdentificacion": "05", "identificacion": "1710034065",
                 "razonSocial": "Juan Pérez", "email": "juan@example.com" },
  "detalles": [{ "codigoPrincipal": "CONS", "descripcion": "Consulta",
                 "cantidad": 1, "precioUnitario": 40, "descuento": 0,
                 "impuestos": [{ "codigo": "2", "codigoPorcentaje": "0",
                                 "tarifa": 0, "baseImponible": 40, "valor": 0 }] }],
  "pagos": [{ "formaPago": "01", "total": 40 }]
}
```

La nota de crédito cambia `pagos` por `codDocModificado`, `numDocModificado`
(`001-001-000000101`), `fechaEmisionDocSustento` y `motivo`.

El bloque `emisor`, el ambiente y el secuencial los pone el servidor; enviarlos
produce `400`.

| HTTP | Significado | Qué hacer |
|---|---|---|
| 201 | El SRI respondió (`estado`: `AUTORIZADO`, `DEVUELTA`, …) | Guardar `claveAcceso` y `estado` |
| 202 | En cola, o enviado sin respuesta (`PENDIENTE` / `INCIERTO`) | **No reemitir.** Esperar webhook o sincronizar |
| 200 + `Idempotent-Replay` | Ya se había procesado | Usar la respuesta |
| 409 | Petición en curso, o el origen ya tiene comprobante | Consultar la referencia |
| 422 | Misma clave con otro contenido | Error del llamador |
| 400 / 404 | Datos o configuración inválidos; nada se envió | Corregir y reintentar |
| 403 | `TENANT_NOT_PROVISIONED`, `TENANT_INACTIVE` o falta permiso | — |

Reglas para el llamador:

- Reintente un fallo de red con **la misma** `Idempotency-Key` y el mismo cuerpo.
- Genere una clave nueva solo para corregir un rechazo (`DEVUELTA`,
  `RECHAZADO`, `NO AUTORIZADO`) o un error 400.
- Una referencia admite una sola factura vigente y una sola nota de crédito
  vigente. Para varias devoluciones parciales use el id de cada devolución.
- En modo asíncrono (`SRI_EMISION_ASYNC=true`) la respuesta no trae
  `claveAcceso`; consúltela por referencia.

### 3.3 Consultar y corregir

| Método y ruta | Permiso |
|---|---|
| `GET /comprobantes` (filtros: `estado`, `tipoComprobante`, `fechaDesde`, `fechaHasta`, `identificacionComprador`, `rucEmisor`, `limit`, `cursor`) | read |
| `GET /referencias/{tipo}/{id}` | read |
| `GET /comprobantes/{claveAcceso}` · `/xml` · `/ride` | read |
| `POST /sincronizar` `{ rucEmisor?, reintentar?, limite? }` | emit |
| `POST /comprobantes/{claveAcceso}/reintentar` | emit |
| `POST /comprobantes/{claveAcceso}/anular` (solo no autorizados) | void |

Un recurso de otra clínica responde `404`. Programe `sincronizar` periódicamente
en cada clínica que tenga comprobantes pendientes.

## 4. Webhooks

Eventos: `comprobante.autorizado`, `comprobante.rechazado`,
`comprobante.anulado`, `comprobante.persistencia_fallida`.

```json
{ "evento": "comprobante.autorizado",
  "payload": { "tenantId": "…", "emisorId": "…", "claveAcceso": "…",
               "referencia": { "tipo": "PATIENT_PAYMENT", "id": "…" } },
  "timestamp": "2026-11-26T15:00:00.000Z" }
```

El receptor debe:

1. Verificar `X-Webhook-Signature` = HMAC-SHA256 (hex) del **cuerpo crudo** con
   el secreto de la clínica indicada por `payload.tenantId`, comparando con
   `timingSafeEqual`.
2. Ser idempotente: la entrega se reintenta.
3. No depender del orden ni de recibirlos todos; la consulta es la fuente de
   verdad.

## 5. Sugerencias para el módulo `billing` del API clínico

- Rutas `clinics/:clinicId/billing/...` con `ClinicMembershipGuard` y
  `@ClinicRoles`.
- Guardar `Invoice { clinicId, sourceType, sourceId, claveAcceso, estado }` con
  `@@unique([clinicId, sourceType, sourceId])`.
- Identificación SRI: cédula `05`, RUC `04`, pasaporte `06`, consumidor final
  `07` con `9999999999999` (el SRI limita su monto).
- Anular un pago ya facturado requiere una nota de crédito.

## 6. Cambios de comportamiento para los usuarios actuales

- Emisores, certificados, comprobantes, webhooks y eventos quedan limitados al
  tenant. Un usuario sin tenant (no SUPERADMIN) ya no accede a datos.
- Registrar un usuario no SUPERADMIN exige `tenantId`.
- El rol y el tenant se leen de la base en cada petición; un tenant inactivo
  bloquea a sus usuarios.
- Un RUC solo puede pertenecer a un tenant.
- Solo SUPERADMIN usa `/templates`, `/images`, `/generate-pdf`, `/documents` y
  modifica el catálogo de retenciones.
- `/pdfs` e `/images` ya no se sirven salvo `SERVE_PUBLIC_FILES=true`.
- Toda emisión exige que el emisor y el punto de emisión existan, también con
  secuencial manual; un secuencial manual ocupado responde `409`.
- Los certificados se guardan en `certs/{tenant}/{emisor}/{uuid}.p12`; el
  `fileName` es ese identificador. Los archivos antiguos siguen funcionando.

## 7. Pruebas

```bash
npm test            # unitarias
npm run test:e2e -- internal-api sri-     # HTTP, sin infraestructura

# Integración: PostgreSQL 17 y Redis DESECHABLES (se crean y borran bases)
docker run -d --name mt-pg -e POSTGRES_PASSWORD=test -p 127.0.0.1:55432:5432 postgres:17-alpine
docker run -d --name mt-redis -p 127.0.0.1:56379:6379 redis:7-alpine redis-server --maxmemory-policy noeviction
TEST_DATABASE_URL=postgres://postgres:test@127.0.0.1:55432/postgres TEST_REDIS_PORT=56379 \
  npm run test:int -- --forceExit
```

`TEST_REDIS_PORT` se **vacía** (`FLUSHALL`): no apunte a un Redis con datos. Sin
estas variables las pruebas de integración se omiten.

## 8. Limitaciones conocidas

- Un comprobante `INCIERTO` sin registro local (falló la base tras enviar al SRI)
  mantiene bloqueado su origen. Verifíquelo en el SRI antes de corregirlo a mano.
- Dos emisiones simultáneas con el mismo secuencial **manual** por las rutas de
  usuario pueden pasar la verificación previa. La API interna no admite
  secuenciales manuales.
- XML y certificados están en disco local (no S3). El binario P12 también se
  guarda en la base de datos.
- El token de servicio no tiene protección contra reutilización dentro de su
  vida (≤ 120 s).
- Las URL de webhook no se filtran contra direcciones internas (SSRF); el
  destino habitual es el propio API clínico en red privada.
- El login local conserva su refresh token sin rotación ni revocación; úselo solo
  para operar la plataforma.
- La caché de puntos de emisión puede tardar 5 minutos en reflejar una baja.
