# Guía interna de integración con la API de facturación electrónica

> **Idioma:** Español · [English](integration-guide.en.md)
>
> **Para quién:** equipos de desarrollo y operación que conectan una aplicación a este servicio.
> **Vigencia:** rama `develop`, noviembre de 2026.

Esta guía explica qué se necesita, cómo se hace la integración y cómo debe comportarse. Es válida para cualquier aplicación (sistema clínico, punto de venta, ERP, tienda en línea). Existe además un ejemplo aplicado al sistema clínico en [integracion-sistema-clinico.md](integracion-sistema-clinico.md).

> ⚠️ La integración se ha probado con respuestas del SRI **simuladas**. Antes de producción complete la [lista de salida a producción](#11-lista-de-salida-a-producción) contra el ambiente de pruebas real (`celcer`).

## Contenido

1. [Cómo funciona](#1-cómo-funciona)
2. [Requisitos](#2-requisitos)
3. [Puesta en marcha del servicio](#3-puesta-en-marcha-del-servicio)
4. [Autenticación](#4-autenticación)
5. [Convenciones de la API](#5-convenciones-de-la-api)
6. [Alta de una empresa](#6-alta-de-una-empresa)
7. [Emisión de comprobantes](#7-emisión-de-comprobantes)
8. [Consulta, corrección y anulación](#8-consulta-corrección-y-anulación)
9. [Webhooks](#9-webhooks)
10. [Cómo implementar su lado](#10-cómo-implementar-su-lado)
11. [Lista de salida a producción](#11-lista-de-salida-a-producción)
12. [Errores](#12-errores)
13. [Limitaciones conocidas](#13-limitaciones-conocidas)

---

## 1. Cómo funciona

### 1.1 Arquitectura

```
Usuarios ──sesión propia──► Su aplicación (backend) ──token de servicio──► Facturación /internal/v1 ──► SRI
                                    ▲                                              │
                                    └──────────────── webhook firmado ─────────────┘
```

- Su aplicación conserva su propio login. Los usuarios **no** inician sesión en facturación.
- La comunicación es **servidor a servidor**. El navegador o la app móvil nunca llaman a facturación.
- Cada empresa de su aplicación es un **tenant** aislado en facturación.

### 1.2 Conceptos

| Concepto | Significado |
|---|---|
| Tenant | Una empresa. Se identifica con un UUID que **su aplicación elige** (use el id de la empresa). |
| Emisor | Un RUC con su certificado. Un tenant puede tener varios. |
| Punto de emisión | Par establecimiento-punto (`001-001`). Lleva la numeración. |
| Token de servicio | JWT de vida corta que su backend firma en cada llamada. |
| Referencia | El origen del comprobante en su sistema (`{ "tipo": "SALE", "id": "..." }`). |
| `Idempotency-Key` | Cabecera que garantiza que un reintento no emita dos veces. |
| Clave de acceso | Identificador de 49 dígitos del comprobante ante el SRI. |

### 1.3 Reparto de responsabilidades

| Su aplicación | Facturación |
|---|---|
| Autenticar usuarios y decidir quién puede facturar o anular | Verificar el token y limitar todo a su tenant |
| Calcular precios, bases, impuestos y pagos | Validar formato, identificación y códigos contra catálogos |
| Indicar el origen y la clave de idempotencia | Asignar secuencial, ambiente y datos del emisor |
| Guardar la solicitud, la clave de acceso, el estado y los mensajes del SRI | Firmar el XML, enviarlo al SRI y guardar el comprobante |
| Programar la sincronización de pendientes | Consultar al SRI cuando se lo pidan y notificar cambios |

### 1.4 Reglas que no se negocian

1. El tenant sale **siempre** del token verificado, nunca del cuerpo, la URL o una cabecera.
2. La clave privada vive **solo** en su backend.
3. Un resultado `201` no significa autorizado: revise `estado`.
4. Ante la duda, **no reemita**: reintente con la misma clave o consulte la referencia.

---

## 2. Requisitos

### 2.1 Infraestructura del servicio de facturación

| Componente | Requisito |
|---|---|
| Node.js | 22 (versión del `Dockerfile`) |
| PostgreSQL | 17 (versión del esquema y de las pruebas), con la extensión `uuid-ossp` en el esquema `extensions` |
| Redis | 7, con `maxmemory-policy noeviction` (colas de trabajo) |
| Salida a internet | `celcer.sri.gob.ec` (pruebas), `cel.sri.gob.ec` (producción); catastro: `srienlinea.sri.gob.ec`, `declaraciones.sri.gob.ec` |
| Disco persistente | Certificados, XML y PDF, con copia de seguridad |
| Carbone | Opcional para el RIDE: sin plantilla o sin servicio se usa un generador interno. La variable `CARBONE_API` sí es obligatoria |
| Red | Facturación accesible solo desde la red privada |

### 2.2 Su aplicación

- Un backend propio capaz de firmar JWT con **RS256 o ES256**.
- Un cliente HTTP de servidor (sin cabecera `Origin`) con un tiempo de espera amplio para emitir (se sugiere 120 s o más).
- Base de datos para registrar cada solicitud de facturación (ver [sección 10](#10-cómo-implementar-su-lado)).
- Un endpoint HTTP para recibir webhooks, accesible desde facturación.
- Un programador de tareas para sincronizar comprobantes pendientes.
- Control de permisos propio: qué usuario puede emitir, anular o configurar.

### 2.3 Datos de cada empresa

| Dato | Notas |
|---|---|
| UUID de la empresa | Será el id del tenant. No cambia nunca |
| RUC, razón social, dirección matriz | Un RUC solo puede pertenecer a un tenant |
| Nombre comercial, obligado a contabilidad, contribuyente especial, agente de retención, RIMPE | Según el caso |
| Certificado de firma `.p12` y su contraseña | Vigente, máximo 5 MB |
| Códigos de establecimiento y punto de emisión | 3 dígitos cada uno |
| Último secuencial usado en el sistema anterior | Solo si migra |
| Habilitación en el SRI para comprobantes electrónicos | Producción requiere la aprobación del SRI |

### 2.4 Antes de empezar: alcance actual

- **Una instancia confía en una sola clave pública, un emisor de token (`iss`) y una audiencia.** Cada aplicación integradora necesita su propia instancia, o varias aplicaciones deben pasar por un único componente que firme los tokens.
- La API interna emite **facturas** y **notas de crédito**. Notas de débito, retenciones y guías de remisión no están en `/internal/v1`.

---

## 3. Puesta en marcha del servicio

### 3.1 Base de datos

En una instalación existente haga una copia de seguridad, detenga la aplicación y espere a que la cola `sri-emision` quede vacía (los trabajos sin tenant se descartan). Omita entonces los dos primeros comandos.

```bash
# Solo instalaciones nuevas
psql -d <bd> -c 'CREATE SCHEMA IF NOT EXISTS extensions; CREATE EXTENSION IF NOT EXISTS "uuid-ossp" WITH SCHEMA extensions;'
psql -v ON_ERROR_STOP=1 -d <bd> -f database/init.sql

# Todas las instalaciones
psql -d <bd> -f database/migrations/000_preflight.sql                          # solo lectura
psql -v ON_ERROR_STOP=1 -d <bd> -f database/migrations/001_multitenant.sql

# Recomendado en producción: Row Level Security
psql -v ON_ERROR_STOP=1 -d <bd> -f database/migrations/002_rls.sql
```

- `001` se detiene sin cambiar nada si hay emisores sin tenant, RUC repetidos, secuenciales duplicados o comprobantes cruzados entre emisores. También desactiva los webhooks sin tenant.
- Con RLS, la aplicación debe conectarse con un rol sin superusuario ni `BYPASSRLS` (el SQL para crearlo está en la cabecera de `002_rls.sql`) y `DB_RLS_ENABLED=true`. Si el rol o las políticas no son correctos, no arranca. Reversión: `003_rls_rollback.sql`.
- `init.sql` crea un superadministrador con una contraseña publicada en el README: **cámbiela**.
- Configure el RUC del proveedor del sistema (Resolución NAC-DGERCGC26-00000027), que se añade a cada comprobante:

```sql
UPDATE sistema_config SET valor = '<RUC de 13 dígitos>' WHERE clave = 'PROVEEDOR_RUC';
```

### 3.2 Par de claves

```bash
openssl genrsa -out billing-service.key 2048                 # SOLO en su aplicación
openssl rsa -in billing-service.key -pubout -out billing-service.pub
base64 -w0 billing-service.pub                               # valor de SERVICE_AUTH_PUBLIC_KEY
```

### 3.3 Variables de entorno

Obligatorias para arrancar: `PORT`, `PUBLIC_URL`, `CARBONE_API`, `SRI_RECEPTION_WSDL`, `SRI_AUTHORIZATION_WSDL`, `JWT_SECRET`, `ENCRYPTION_KEY`, `ENCRYPTION_SALT`, `TEMPLATES_DIR`, `PDFS_DIR`, `CERTS_DIR`, `XMLS_DIR`. Además configure `DB_*` y `REDIS_*`. La plantilla completa está en [`.env.example`](../.env.example); el archivo que se carga es `.env.<NODE_ENV>`.

| Variable de integración | Por defecto | Uso |
|---|---|---|
| `SERVICE_AUTH_PUBLIC_KEY` | vacía | Clave pública en PEM o base64. Vacía = API interna cerrada |
| `SERVICE_AUTH_ISSUER` | `medical-api` | `iss` esperado. **Cámbielo por el nombre de su aplicación** |
| `SERVICE_AUTH_AUDIENCE` | `billing-api` | `aud` esperado |
| `SERVICE_AUTH_MAX_TTL_SECONDS` | `120` | Vida máxima del token |
| `DB_RLS_ENABLED` | `false` | Activa RLS |
| `SERVE_PUBLIC_FILES` | `false` | Sirve `/pdfs` e `/images` sin autenticación. Déjelo en `false` |
| `SRI_EMISION_ASYNC` | `false` | `true` encola las emisiones (contingencia) |
| `THROTTLE_LIMIT` / `THROTTLE_TTL` | `100` / `60000` | Peticiones por ventana (ms) |
| `SRI_SYNC_MAX_LIMIT` | `500` | Tope de comprobantes por sincronización |
| `SRI_REQUEST_DELAY_MS` | `150` | Pausa entre consultas al sincronizar |

El endpoint del SRI se elige según el **ambiente del emisor**. Las variables `*_WSDL` son obligatorias y la de recepción se usa en la verificación de estado.

Guarde `ENCRYPTION_KEY` y `ENCRYPTION_SALT` junto con las copias de seguridad: sin ellas no se pueden descifrar las contraseñas de los certificados.

### 3.4 Arranque y verificación

```bash
npm install --legacy-peer-deps
npm run build
node dist/main
```

`GET /status` (sin autenticación) informa el estado de la base, Redis, memoria y conectividad con el SRI.

---

## 4. Autenticación

Cada petición lleva `Authorization: Bearer <token>`, un JWT firmado por su backend.

| Claim | Obligatorio | Contenido |
|---|---|---|
| `tid` | Sí | UUID de la empresa (tenant) |
| `sub` | Sí | Id del usuario o proceso que actúa (queda en auditoría) |
| `scope` | Sí | Arreglo o texto separado por espacios |
| `iss` | Sí | Igual a `SERVICE_AUTH_ISSUER` |
| `aud` | Sí | Igual a `SERVICE_AUTH_AUDIENCE` |
| `iat`, `exp` | Sí | `exp - iat` ≤ 120 s |
| `jti` | Recomendado | Identificador del token (auditoría) |
| `crole` | Opcional | Rol del usuario en la empresa (informativo) |

| Permiso | Permite |
|---|---|
| `billing:read` | Consultar configuración y comprobantes, descargar XML y RIDE |
| `billing:emit` | Emitir, sincronizar y reintentar |
| `billing:void` | Anular comprobantes no autorizados |
| `billing:admin` | Configurar empresa, emisores, certificados, puntos y webhook |

Los permisos no se incluyen unos en otros. Pida **solo** el que requiera la acción.

**Node.js** (`jsonwebtoken`):

```js
import jwt from 'jsonwebtoken';
import { randomUUID } from 'node:crypto';

export function billingToken({ companyId, userId, scopes }) {
  return jwt.sign(
    { tid: companyId, scope: scopes },
    process.env.BILLING_PRIVATE_KEY,
    {
      algorithm: 'RS256',
      subject: userId,
      issuer: 'mi-app',
      audience: 'billing-api',
      expiresIn: 60,
      jwtid: randomUUID(),
    },
  );
}
```

**Python** (`PyJWT`):

```python
import time, uuid, jwt

def billing_token(company_id, user_id, scopes):
    now = int(time.time())
    claims = {
        "tid": company_id, "sub": user_id, "scope": scopes,
        "iss": "mi-app", "aud": "billing-api",
        "iat": now, "exp": now + 60, "jti": str(uuid.uuid4()),
    }
    return jwt.encode(claims, PRIVATE_KEY, algorithm="RS256")
```

Obtenga `companyId` de la membresía que su servidor **ya validó** para ese usuario, nunca de un dato que envíe el cliente sin comprobar. Mantenga los relojes sincronizados: la tolerancia es de 5 s.

---

## 5. Convenciones de la API

- Base: `https://<facturacion>/internal/v1`. Cuerpos en JSON, salvo la subida del certificado.
- Las peticiones con cabecera `Origin` (navegador) se rechazan.
- Un campo o parámetro no declarado produce `400`.
- Las respuestas correctas devuelven el objeto directamente. Los errores tienen esta forma:

```json
{ "success": false, "error": "mensaje" }
```

  En errores de validación `error` es un arreglo de textos. El cuerpo de error **no** incluye otros datos: ante un `409` consulte `GET /referencias/{tipo}/{id}`.

- Límite: 100 peticiones por minuto **por empresa y por endpoint**, en cada instancia. Al excederlo responde `429`.
- Un recurso de otra empresa responde como inexistente (`404`).
- Los nombres de campos están en español y deben enviarse tal cual.

---

## 6. Alta de una empresa

Ejecute los pasos en orden. Todos usan `billing:admin` y pueden repetirse sin duplicar datos.

| # | Método y ruta | Resultado |
|---|---|---|
| 1 | `PUT /tenant` | Crea o renombra el tenant |
| 2 | `PUT /emisores/{ruc}` | Crea o actualiza el emisor |
| 3 | `POST /emisores/{ruc}/certificado` | Vincula el certificado |
| 4 | `PUT /emisores/{ruc}/puntos-emision` | Crea o actualiza un punto |
| 5 | `PUT /webhook` | Registra su receptor de eventos |

### 6.1 Tenant

```json
PUT /tenant
{ "nombre": "Comercial Ejemplo S.A." }
```

Responde `{ "id", "nombre", "plan", "estado" }`. No reactiva un tenant suspendido.

### 6.2 Emisor

```json
PUT /emisores/1790012345001
{
  "razonSocial": "Comercial Ejemplo S.A.",
  "direccionMatriz": "Av. Principal 123",
  "ambiente": "1",
  "nombreComercial": "Ejemplo",
  "obligadoContabilidad": true
}
```

- Obligatorios: `razonSocial`, `direccionMatriz`, `ambiente` (`"1"` o `"pruebas"`; `"2"` o `"produccion"`).
- Opcionales: `nombreComercial`, `obligadoContabilidad`, `contribuyenteEspecial`, `agenteRetencion`, `contribuyenteRimpe`.
- Si el RUC pertenece a otro tenant responde `409`.
- Un emisor inactivo se reactiva.

### 6.3 Certificado

```bash
curl -X POST "$BILLING/internal/v1/emisores/1790012345001/certificado" \
  -H "Authorization: Bearer $TOKEN" \
  -F "cert=@firma.p12" -F "password=$P12_PASSWORD"
```

Responde `201` con `{ fileName, ruc, validoHasta, diasRestantes, titular, advertencia }`.

- Se rechaza un certificado vencido, aún no vigente o con contraseña incorrecta.
- El servicio **no comprueba** que el titular corresponda al RUC: verifique `titular`.
- Avise a la empresa cuando `diasRestantes` sea bajo (`advertencia` aparece desde 30 días).
- No almacene el archivo ni la contraseña en su aplicación si no lo necesita.

### 6.4 Punto de emisión

```json
PUT /emisores/1790012345001/puntos-emision
{
  "establecimiento": "001",
  "puntoEmision": "001",
  "direccionEstablecimiento": "Av. Principal 123",
  "descripcion": "Caja principal",
  "secuencialInicial": { "factura": 1520, "notaCredito": 30 }
}
```

- `secuencialInicial` es el **último número ya usado**; la emisión continúa en el siguiente. El contador nunca retrocede por esta API.
- Envíe **siempre** `direccionEstablecimiento`. La dirección pertenece al establecimiento: al crear un segundo punto sin ella, se sobrescribe con la dirección matriz.

### 6.5 Webhook

```json
PUT /webhook
{ "url": "https://mi-app.interna/webhooks/facturacion" }
```

- Hay un webhook por empresa para esta API. Sin `eventos` se suscribe a los cuatro de la [sección 9](#9-webhooks).
- El `secreto` completo **solo** se devuelve al crearlo o con `"regenerarSecreto": true`. Guárdelo cifrado, asociado a la empresa.

### 6.6 Consultas de configuración (`billing:read`)

`GET /tenant` (`404` si no existe), `GET /emisores` (activos, con `tieneCertificado` y `certificadoValidoHasta`), `GET /emisores/{ruc}/puntos-emision` (con sus secuenciales).

### 6.7 Paso de pruebas a producción

Cambie `ambiente` a `"2"` con `PUT /emisores/{ruc}`. **La numeración es compartida entre ambientes**: use en pruebas un punto de emisión distinto al de producción. Para bajar un contador se necesita al operador de la plataforma.

---

## 7. Emisión de comprobantes

`POST /facturas` y `POST /notas-credito`, permiso `billing:emit`.

### 7.1 Idempotencia

| Elemento | Regla |
|---|---|
| Cabecera `Idempotency-Key` | Obligatoria. 8 a 128 caracteres: letras, números, `. _ : -` |
| `referencia.tipo` | Letras, números, `_ . -`, máximo 50 |
| `referencia.id` | Letras, números, `_ . : -`, máximo 100 |

- Misma clave y mismo cuerpo: no emite de nuevo y devuelve el resultado.
- Misma clave con otro cuerpo u otro tipo de comprobante: `422`.
- Una referencia admite **una factura vigente y una nota de crédito vigente**, aunque cambie la clave. Para varias devoluciones parciales use el id de cada devolución.
- La referencia se libera cuando el comprobante queda `DEVUELTA`, `RECHAZADO`, `NO AUTORIZADO` o `ANULADO`.
- Para corregir un rechazo use una **clave nueva**. La anterior seguirá devolviendo el resultado antiguo.
- Si la petición falla antes de enviar al SRI, la clave se libera.

### 7.2 Campos comunes

| Campo | Obligatorio | Notas |
|---|---|---|
| `referencia` | Sí | Origen en su sistema |
| `fechaEmision` | Sí | `dd/mm/yyyy`, fecha local de Ecuador |
| `comprador` | Sí | `tipoIdentificacion`, `identificacion`, `razonSocial`; opcionales `direccion`, `telefono`, `email` |
| `detalles` | Sí | Al menos uno |
| `rucEmisor` | Si hay varios emisores | |
| `establecimiento`, `puntoEmision` | Si hay varios puntos activos | |
| `infoAdicional` | No | `[{ "nombre", "valor" }]`. Correo, teléfono y dirección del comprador se añaden solos |

**No envíe** `emisor`, `ambiente` ni `secuencial`: los pone el servidor (`400`).

Cada elemento de `detalles`: `codigoPrincipal`, `descripcion`, `cantidad`, `precioUnitario`, `descuento` (valor en dólares, no porcentaje), `impuestos`; opcionales `codigoAuxiliar`, `detallesAdicionales` y, solo en factura, `unidadMedida`.

Cada impuesto: `codigo`, `codigoPorcentaje`, `tarifa`, `baseImponible`, `valor`.

| Catálogo | Códigos de uso frecuente |
|---|---|
| Identificación | `04` RUC · `05` cédula · `06` pasaporte · `07` consumidor final (`9999999999999`) · `08` exterior |
| Impuesto | `2` IVA · `3` ICE · `5` IRBPNR |
| Porcentaje de IVA | `0` 0 % · `4` 15 % · `5` 5 % · `6` no objeto · `7` exento |
| Forma de pago | `01` sin sistema financiero · `16` débito · `19` crédito · `20` otros con sistema financiero |

Los catálogos vigentes están en la base de datos y pueden cambiar.

### 7.3 Cálculos (responsabilidad de su aplicación)

- Subtotal de línea = `cantidad × precioUnitario − descuento`. El descuento no puede superar el bruto.
- El servidor suma líneas e impuestos para obtener los totales, pero toma `baseImponible` y `valor` **tal como usted los envía** y no comprueba que los pagos cuadren.
- Redondee a 2 decimales y verifique que la suma de `pagos[].total` sea igual al total con impuestos. Si no cuadra, el SRI puede devolver el comprobante.

### 7.4 Factura

```http
POST /internal/v1/facturas
Authorization: Bearer <token>
Idempotency-Key: sale-8f1c2a-1
Content-Type: application/json
```

```json
{
  "referencia": { "tipo": "SALE", "id": "8f1c2a" },
  "fechaEmision": "28/11/2026",
  "comprador": {
    "tipoIdentificacion": "05",
    "identificacion": "1710034065",
    "razonSocial": "Juan Pérez",
    "email": "juan@example.com"
  },
  "detalles": [
    {
      "codigoPrincipal": "SERV-01",
      "descripcion": "Servicio",
      "cantidad": 1,
      "precioUnitario": 40,
      "descuento": 0,
      "impuestos": [
        { "codigo": "2", "codigoPorcentaje": "4", "tarifa": 15, "baseImponible": 40, "valor": 6 }
      ]
    }
  ],
  "pagos": [{ "formaPago": "01", "total": 46 }]
}
```

La factura exige `pagos` (`formaPago`, `total`; opcionales `plazo`, `unidadTiempo`: `dias`, `meses`, `años`) y admite `guiaRemision`. La identificación del comprador se valida; un RUC inexistente en el catastro se rechaza cuando el catastro responde.

### 7.5 Nota de crédito

Usa los campos comunes y `detalles`, sin `pagos`, más:

```json
{
  "codDocModificado": "01",
  "numDocModificado": "001-001-000001521",
  "fechaEmisionDocSustento": "28/11/2026",
  "motivo": "Devolución del servicio"
}
```

El servicio **no verifica** que la factura modificada exista ni que el valor sea coherente: hágalo en su aplicación. Use una referencia propia, por ejemplo `{ "tipo": "REFUND", "id": "..." }`.

### 7.6 Respuestas

| HTTP | Situación | Qué hacer |
|---|---|---|
| `201` | Se obtuvo un resultado del SRI | Guardar `claveAcceso`, `estado` y `mensajes`; **revisar `estado`** |
| `202` | Enviado sin respuesta definitiva, o encolado | No reemitir; sincronizar o esperar el webhook |
| `200` + `Idempotent-Replay: true` | Ya se había procesado | Usar la respuesta |
| `400` / `404` | Datos o configuración inválidos | Corregir y reenviar |
| `409` | En proceso, o la referencia ya tiene comprobante | Consultar la referencia |
| `422` | Clave reutilizada con otro contenido | Corregir su código |

```json
{
  "success": true,
  "claveAcceso": "<49 dígitos>",
  "estado": "AUTORIZADO",
  "fechaAutorizacion": "...",
  "numeroAutorizacion": "...",
  "xmlAutorizado": "<?xml ...>",
  "mensajes": []
}
```

Guarde `mensajes` (`identificador`, `mensaje`, `tipo`, `informacionAdicional`) cuando los reciba: las consultas posteriores y las respuestas repetidas no los incluyen. Considere válido `numeroAutorizacion` **solo** si `estado` es `AUTORIZADO`.

### 7.7 Estados

| Estado | Significado | ¿Bloquea la referencia? | Acción |
|---|---|---|---|
| `AUTORIZADO` | Comprobante válido | Sí | Entregar XML y RIDE. Corregir con nota de crédito |
| `EN PROCESO` | El SRI lo recibió y aún no autoriza | Sí | Sincronizar más tarde |
| `PENDIENTE` | El SRI no respondió | Sí | Sincronizar con `reintentar: true` |
| `INCIERTO` | Se envió pero no hay registro local | Sí | Verificar en el SRI; requiere al operador |
| `EN_COLA` | Solo modo asíncrono | Sí | Consultar la referencia |
| `DEVUELTA` | Rechazado en la recepción | No | Corregir y emitir con clave nueva |
| `NO AUTORIZADO` | Rechazado en la autorización | No | Igual |
| `RECHAZADO` | Rechazo informado por el SRI | No | Igual |
| `ANULADO` | Anulado | No | Ninguna |

Un fallo posterior a la reserva del número (por ejemplo, un emisor sin certificado) puede dejar un salto en la numeración.

### 7.8 Flujo normal

```mermaid
sequenceDiagram
    participant A as Su aplicación
    participant F as Facturación
    participant S as SRI
    A->>A: Guardar solicitud y clave de idempotencia
    A->>F: POST /facturas
    F->>F: Validar, numerar y firmar
    F->>S: Recepción y autorización
    alt El SRI responde
        S-->>F: Resultado
        F-->>A: 201 con claveAcceso y estado
        F--)A: Webhook autorizado o rechazado
    else Sin respuesta
        F-->>A: 202 PENDIENTE
        A->>F: POST /sincronizar (periódico)
        F->>S: Consulta
        F--)A: Webhook al cambiar el estado
    end
```

### 7.9 Modo asíncrono (`SRI_EMISION_ASYNC=true`)

Pensado como contingencia; el modo recomendado es el síncrono.

- Responde `202` con `{ mensaje, jobId, estado: "EN_COLA" }`, **sin** `claveAcceso`.
- Obtenga el resultado con `GET /referencias/{tipo}/{id}`.
- Las validaciones de negocio ocurren en el proceso en segundo plano. Si fallan antes del envío, **no hay webhook**: la referencia queda sin comprobante y la clave se libera tras el último intento. Vigile las referencias que sigan vacías.

---

## 8. Consulta, corrección y anulación

| Método y ruta | Permiso | Uso |
|---|---|---|
| `GET /comprobantes` | read | Listado con filtros |
| `GET /referencias/{tipo}/{id}` | read | Comprobantes de un origen (arreglo, puede estar vacío) |
| `GET /comprobantes/{claveAcceso}` | read | Detalle con líneas |
| `GET /comprobantes/{claveAcceso}/xml` | read | XML autorizado (`404` si no existe) |
| `GET /comprobantes/{claveAcceso}/ride` | read | PDF |
| `POST /sincronizar` | emit | Consulta al SRI los pendientes |
| `POST /comprobantes/{claveAcceso}/reintentar` | emit | Reenvía el mismo XML firmado |
| `POST /comprobantes/{claveAcceso}/anular` | void | Anula un comprobante no autorizado |

### 8.1 Listado

Filtros: `estado`, `tipoComprobante` (`01`, `04`), `fechaDesde` y `fechaHasta` (`YYYY-MM-DD`), `identificacionComprador`, `rucEmisor`, `establecimiento`, `puntoEmision`, `limit` (20 por defecto, máximo 100) y `cursor`.

Responde `{ data, meta, nextCursor, hasMore }`. **Pagine con `cursor`** usando `nextCursor`; el parámetro `page` no desplaza los resultados. `meta.total` solo viene sin cursor. En el listado y el detalle el campo se llama `numAutorizacion`.

El RIDE se genera en cualquier estado: entréguelo al cliente **solo** si está `AUTORIZADO`.

### 8.2 Sincronización

```json
POST /sincronizar
{ "reintentar": true, "limite": 50 }
```

Revisa comprobantes `PENDIENTE`, `EN PROCESO` y `DEVUELTA` del tenant. Campos opcionales: `rucEmisor`, `reintentar`, `limite` (1 a 500; 200 por defecto). Con `reintentar: true` reenvía los que el SRI no tiene, **incluidos los devueltos** que no hayan sido reemplazados.

Responde `{ procesados, actualizados, reintentados, errores, detalle }`.

**No hay tarea automática**: su aplicación debe llamarla, por ejemplo cada 5 a 15 minutos, para cada empresa con comprobantes sin resolver. Use un `limite` moderado porque la llamada es síncrona.

### 8.3 Reintento

Admite `DEVUELTA`, `RECHAZADO`, `PENDIENTE` y `EN PROCESO`. Reenvía el XML sin cambios, así que sirve para fallos temporales, no para corregir datos. Responde `{ claveAcceso, estado, fechaAutorizacion?, mensaje, errores? }`.

### 8.4 Anulación

- Un comprobante `AUTORIZADO` no se anula: emita una nota de crédito.
- Las facturas a consumidor final no se anulan.
- El plazo es hasta el día 7 del mes siguiente a la emisión (o el siguiente día hábil).
- La anulación **cambia el estado solo en facturación; no consulta ni avisa al SRI**. Antes de anular un `PENDIENTE` o `EN PROCESO`, sincronice y confirme que el SRI no lo autorizó.

---

## 9. Webhooks

| Evento | Cuándo | Datos además de los comunes |
|---|---|---|
| `comprobante.autorizado` | Pasa a `AUTORIZADO` | `fechaAutorizacion`, `numeroAutorizacion` |
| `comprobante.rechazado` | El SRI lo rechaza | `estado`, `mensajes` |
| `comprobante.anulado` | Se anula | `estadoAnterior` |
| `comprobante.persistencia_fallida` | No se pudo guardar tras el envío | `error` |

Datos comunes: `tenantId`, `emisorId`, `claveAcceso`, `tipoComprobante` y `referencia` (si existe). Los demás pueden variar según el origen del evento: dependa de los comunes y consulte el resto.

```json
{
  "evento": "comprobante.autorizado",
  "payload": {
    "tenantId": "…", "emisorId": "…", "claveAcceso": "…", "tipoComprobante": "01",
    "referencia": { "tipo": "SALE", "id": "8f1c2a" }
  },
  "timestamp": "2026-11-28T15:00:00.000Z"
}
```

Cabeceras: `X-Webhook-Signature`, `X-Webhook-Event`, `X-Webhook-Attempt`.

### 9.1 Verificación

La firma es HMAC-SHA256 en hexadecimal del **cuerpo crudo**, con el secreto completo (incluido `whsec_`) de la empresa indicada en `payload.tenantId`.

```js
import express from 'express';
import { createHmac, timingSafeEqual } from 'node:crypto';

app.post('/webhooks/facturacion', express.raw({ type: 'application/json' }), async (req, res) => {
  const event = JSON.parse(req.body.toString('utf8'));
  const secret = await findWebhookSecret(event.payload.tenantId);
  if (!secret) return res.sendStatus(401);

  const expected = Buffer.from(createHmac('sha256', secret).update(req.body).digest('hex'));
  const received = Buffer.from(req.get('X-Webhook-Signature') ?? '');
  if (received.length !== expected.length || !timingSafeEqual(received, expected)) {
    return res.sendStatus(401);
  }

  await saveEvent(event);          // guardar y procesar después
  res.sendStatus(204);
});
```

Registre este endpoint antes de cualquier analizador JSON global, para conservar el cuerpo crudo.

### 9.2 Reglas de entrega

- Responda `2xx` rápido (límite de 30 s por intento) y procese después.
- Son **3 intentos**, con esperas de 3 s y 6 s. Si su receptor está caído más tiempo, el evento **se pierde**.
- Puede haber duplicados: deduplique por `evento` + `claveAcceso`.
- El orden no está garantizado y el evento puede llegar **antes** que la respuesta de la emisión: localice el registro por `referencia`.
- El webhook es un aviso. La fuente de verdad son las consultas.

---

## 10. Cómo implementar su lado

### 10.1 Datos mínimos

```
company_billing   (company_id UUID PK, webhook_secret cifrado, configurada_en)

invoice_request   (id, company_id, document_type, source_type, source_id,
                   idempotency_key, request_body, billing_status,
                   access_key, sri_messages, created_at, updated_at)
                  UNIQUE (company_id, idempotency_key)
```

Impida además dos solicitudes **vigentes** para el mismo `(company_id, document_type, source_type, source_id)`.

### 10.2 Algoritmo de emisión

1. Valide que el usuario puede facturar en esa empresa.
2. Calcule el comprobante y **guarde** la solicitud (cuerpo y clave) antes de llamar.
3. Llame con la clave y el cuerpo guardados, firmando un token nuevo.
4. Actúe según la respuesta:

| Respuesta | Acción |
|---|---|
| `201`, `200`, `202` con `claveAcceso` | Guardar clave de acceso y estado |
| `202` o `200` con `jobId` | Marcar en cola y consultar la referencia |
| Error de red, tiempo agotado, `500`, `429` | Reintentar con espera creciente, **misma clave y mismo cuerpo** |
| `409` | Consultar la referencia. Si está vacía, reintentar luego con la misma clave |
| `400`, `404`, `403` | No reintentar solo: corregir datos o configuración |
| `422` | Defecto en su código: la clave se reutilizó |

Una petición interrumpida puede responder `409` durante un tiempo; tras 15 minutos se considera abandonada.

### 10.3 Procesos periódicos

- Sincronizar cada empresa con comprobantes sin estado final.
- Conciliar las solicitudes sin `access_key` usando `GET /referencias`.
- Vigilar el vencimiento de certificados.
- Alertar ante `INCIERTO` y `comprobante.persistencia_fallida`.

### 10.4 Reglas de negocio

- Anular un cobro ya facturado y autorizado requiere una nota de crédito.
- Un tenant suspendido por la plataforma puede **consultar**, pero no emitir ni configurar (`TENANT_INACTIVE`).
- Muestre al usuario los mensajes del SRI para que pueda corregir.

---

## 11. Lista de salida a producción

**Seguridad**
- [ ] Facturación solo en red privada, con TLS hacia su aplicación.
- [ ] Clave privada en un gestor de secretos, solo en su backend.
- [ ] `SERVE_PUBLIC_FILES=false` y contraseña del superadministrador cambiada.
- [ ] RLS activo.
- [ ] Copias de seguridad de base, certificados, XML y claves de cifrado probadas.

**Pruebas contra `celcer`**
- [ ] Factura autorizada y nota de crédito autorizada.
- [ ] Comprobante devuelto, corregido y reemitido con clave nueva.
- [ ] Reintento con la misma clave sin duplicar.
- [ ] Pérdida de conexión: queda pendiente y se resuelve al sincronizar.
- [ ] Webhook verificado; firma inválida rechazada.
- [ ] Una empresa no ve datos de otra (`404`).
- [ ] XML y RIDE descargables.

**Paso a producción**
- [ ] Aprobación del SRI y certificado vigente.
- [ ] Emisor en ambiente `"2"` y punto de emisión de producción con su secuencial.
- [ ] `PROVEEDOR_RUC` configurado.

---

## 12. Errores

| HTTP | Mensaje o causa | Solución |
|---|---|---|
| `401` | Autenticación de servicio no configurada | Definir `SERVICE_AUTH_PUBLIC_KEY` |
| `401` | Token ausente, inválido, expirado o con vida excesiva | Revisar firma, `iss`, `aud`, `exp` y reloj |
| `401` | Falta actor o tenant válido | Incluir `sub` y `tid` (UUID) |
| `403` | Faltan permisos | Añadir el `scope` requerido |
| `403` | `TENANT_NOT_PROVISIONED` | Ejecutar `PUT /tenant` |
| `403` | `TENANT_INACTIVE` | Contactar al operador |
| `400` | Sin emisor, varios emisores o varios puntos | Configurar o indicar `rucEmisor`, `establecimiento`, `puntoEmision` |
| `400` | Identificación o códigos de catálogo inválidos | Corregir datos |
| `400` | Emisor sin certificado | Subir el certificado |
| `404` | Emisor o comprobante inexistente (o de otra empresa) | Revisar identificadores |
| `409` | RUC en otra cuenta | Un RUC pertenece a un tenant |
| `413` | Certificado mayor a 5 MB | Usar un archivo válido |
| `429` | Límite de peticiones | Esperar y reintentar |

---

## 13. Limitaciones conocidas

- Una sola clave pública, `iss` y `aud` por instancia. Rotar la clave exige coordinar el cambio en ambos lados.
- La API interna solo emite facturas y notas de crédito.
- El token de servicio puede reutilizarse mientras no expire (máximo 120 s).
- Las URL de webhook no se filtran contra direcciones internas: restrinja quién puede configurarlas.
- Los webhooks se reintentan pocos segundos y no hay sincronización automática.
- Un `INCIERTO` sin registro local mantiene bloqueada la referencia hasta que el operador lo resuelva.
- El cuerpo de un `409` no devuelve la clave de acceso.
- El listado se pagina solo por cursor.
- XML y certificados se guardan en disco local; el `.p12` también en la base de datos.
- El límite de peticiones se cuenta por instancia.
- La baja de un punto de emisión puede tardar hasta 5 minutos en aplicarse.
