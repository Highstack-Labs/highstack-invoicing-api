# Internal integration guide for the electronic invoicing API

> **Language:** [Español](integration-guide.es.md) · English
>
> **Audience:** development and operations teams connecting an application to this service.
> **Applies to:** `develop` branch, November 2026.

This guide covers what you need, how to integrate and how the integration must behave. It applies to any application (clinic system, point of sale, ERP, online store). A worked example for the clinic system is available in Spanish: [integracion-sistema-clinico.md](integracion-sistema-clinico.md).

> ⚠️ The integration has been tested with **simulated** SRI (Ecuadorian tax authority) responses. Before production, complete the [go-live checklist](#11-go-live-checklist) against the real SRI test environment (`celcer`).

API paths, field names and status values are in Spanish. Send and compare them exactly as written.

## Contents

1. [How it works](#1-how-it-works)
2. [Requirements](#2-requirements)
3. [Service setup](#3-service-setup)
4. [Authentication](#4-authentication)
5. [API conventions](#5-api-conventions)
6. [Onboarding a company](#6-onboarding-a-company)
7. [Issuing documents](#7-issuing-documents)
8. [Querying, fixing and voiding](#8-querying-fixing-and-voiding)
9. [Webhooks](#9-webhooks)
10. [Implementing your side](#10-implementing-your-side)
11. [Go-live checklist](#11-go-live-checklist)
12. [Errors](#12-errors)
13. [Known limitations](#13-known-limitations)

---

## 1. How it works

### 1.1 Architecture

```
Users ──own session──► Your application (backend) ──service token──► Billing /internal/v1 ──► SRI
                                ▲                                            │
                                └──────────────── signed webhook ────────────┘
```

- Your application keeps its own login. Users do **not** sign in to billing.
- Communication is **server to server**. Browsers and mobile apps never call billing.
- Each company in your application is an isolated **tenant** in billing.

### 1.2 Concepts

| Concept | Meaning |
|---|---|
| Tenant | A company, identified by a UUID that **your application chooses** (use your company id). |
| Issuer (`emisor`) | A RUC (taxpayer id) with its certificate. A tenant may have several. |
| Emission point (`punto de emisión`) | Establishment-point pair (`001-001`). It owns the numbering. |
| Service token | Short-lived JWT your backend signs for each call. |
| Reference (`referencia`) | The origin of the document in your system (`{ "tipo": "SALE", "id": "..." }`). |
| `Idempotency-Key` | Header that guarantees a retry never issues twice. |
| Access key (`claveAcceso`) | 49-digit identifier of the document at the SRI. |

### 1.3 Responsibilities

| Your application | Billing |
|---|---|
| Authenticate users and decide who may issue or void | Verify the token and restrict everything to its tenant |
| Calculate prices, tax bases, taxes and payments | Validate format, buyer id and catalog codes |
| Provide the origin and the idempotency key | Assign sequence number, environment and issuer data |
| Store the request, access key, status and SRI messages | Sign the XML, send it to the SRI and store the document |
| Schedule synchronization of unresolved documents | Query the SRI on request and notify changes |

### 1.4 Non-negotiable rules

1. The tenant **always** comes from the verified token, never from the body, URL or a header.
2. The private key lives **only** in your backend.
3. A `201` does not mean authorized: check `estado`.
4. When in doubt, **do not issue again**: retry with the same key or query the reference.

---

## 2. Requirements

### 2.1 Billing service infrastructure

| Component | Requirement |
|---|---|
| Node.js | 22 (the `Dockerfile` version) |
| PostgreSQL | 17 (used by the schema and tests), with the `uuid-ossp` extension in the `extensions` schema |
| Redis | 7, with `maxmemory-policy noeviction` (job queues) |
| Outbound access | `celcer.sri.gob.ec` (test), `cel.sri.gob.ec` (production); taxpayer registry: `srienlinea.sri.gob.ec`, `declaraciones.sri.gob.ec` |
| Persistent disk | Certificates, XML and PDF files, with backups |
| Carbone | Optional for the RIDE (printable PDF): without a template or service, a built-in generator is used. The `CARBONE_API` variable is still required |
| Network | Billing reachable from the private network only |

### 2.2 Your application

- Your own backend, able to sign JWTs with **RS256 or ES256**.
- A server-side HTTP client (no `Origin` header) with a generous timeout for issuing (120 s or more suggested).
- A database to record every invoicing request (see [section 10](#10-implementing-your-side)).
- An HTTP endpoint for webhooks, reachable from billing.
- A job scheduler to synchronize unresolved documents.
- Your own permission control: who may issue, void or configure.

### 2.3 Data for each company

| Data | Notes |
|---|---|
| Company UUID | Becomes the tenant id. It never changes |
| RUC, legal name, head office address | A RUC can belong to only one tenant |
| Trade name, accounting obligation, special taxpayer, withholding agent, RIMPE regime | As applicable |
| `.p12` signing certificate and password | Currently valid, 5 MB maximum |
| Establishment and emission point codes | 3 digits each |
| Last sequence number used in the previous system | Only when migrating |
| SRI enrolment for electronic documents | Production requires SRI approval |

### 2.4 Before you start: current scope

- **One instance trusts a single public key, token issuer (`iss`) and audience.** Each integrating application needs its own instance, or several applications must go through one component that signs the tokens.
- The internal API issues **invoices** and **credit notes**. Debit notes, withholdings and delivery guides are not available under `/internal/v1`.

---

## 3. Service setup

### 3.1 Database

On an existing installation, back up first, stop the application and wait until the `sri-emision` queue is empty (jobs without a tenant are discarded). Then skip the first two commands.

```bash
# New installations only
psql -d <db> -c 'CREATE SCHEMA IF NOT EXISTS extensions; CREATE EXTENSION IF NOT EXISTS "uuid-ossp" WITH SCHEMA extensions;'
psql -v ON_ERROR_STOP=1 -d <db> -f database/init.sql

# All installations
psql -d <db> -f database/migrations/000_preflight.sql                          # read only
psql -v ON_ERROR_STOP=1 -d <db> -f database/migrations/001_multitenant.sql

# Recommended in production: Row Level Security
psql -v ON_ERROR_STOP=1 -d <db> -f database/migrations/002_rls.sql
```

- `001` stops without changing anything if there are issuers without a tenant, repeated RUCs, duplicate sequence numbers or documents crossed between issuers. It also disables webhooks without a tenant.
- With RLS, the application must connect with a role that is neither superuser nor `BYPASSRLS` (the SQL to create it is in the header of `002_rls.sql`) and set `DB_RLS_ENABLED=true`. If the role or policies are wrong, the application does not start. Rollback: `003_rls_rollback.sql`.
- `init.sql` creates a superadmin with a password published in the README: **change it**.
- Set the RUC of the software provider (resolution NAC-DGERCGC26-00000027), which is added to every document:

```sql
UPDATE sistema_config SET valor = '<13-digit RUC>' WHERE clave = 'PROVEEDOR_RUC';
```

### 3.2 Key pair

```bash
openssl genrsa -out billing-service.key 2048                 # ONLY in your application
openssl rsa -in billing-service.key -pubout -out billing-service.pub
base64 -w0 billing-service.pub                               # value for SERVICE_AUTH_PUBLIC_KEY
```

### 3.3 Environment variables

Required to start: `PORT`, `PUBLIC_URL`, `CARBONE_API`, `SRI_RECEPTION_WSDL`, `SRI_AUTHORIZATION_WSDL`, `JWT_SECRET`, `ENCRYPTION_KEY`, `ENCRYPTION_SALT`, `TEMPLATES_DIR`, `PDFS_DIR`, `CERTS_DIR`, `XMLS_DIR`. Also configure `DB_*` and `REDIS_*`. The full template is [`.env.example`](../.env.example); the loaded file is `.env.<NODE_ENV>`.

| Integration variable | Default | Purpose |
|---|---|---|
| `SERVICE_AUTH_PUBLIC_KEY` | empty | Public key as PEM or base64. Empty = internal API closed |
| `SERVICE_AUTH_ISSUER` | `medical-api` | Expected `iss`. **Change it to your application's name** |
| `SERVICE_AUTH_AUDIENCE` | `billing-api` | Expected `aud` |
| `SERVICE_AUTH_MAX_TTL_SECONDS` | `120` | Maximum token lifetime |
| `DB_RLS_ENABLED` | `false` | Enables RLS |
| `SERVE_PUBLIC_FILES` | `false` | Serves `/pdfs` and `/images` without authentication. Keep `false` |
| `SRI_EMISION_ASYNC` | `false` | `true` queues issuing (contingency) |
| `THROTTLE_LIMIT` / `THROTTLE_TTL` | `100` / `60000` | Requests per window (ms) |
| `SRI_SYNC_MAX_LIMIT` | `500` | Maximum documents per synchronization |
| `SRI_REQUEST_DELAY_MS` | `150` | Pause between queries while synchronizing |

The SRI endpoint is selected by the **issuer's environment**. The `*_WSDL` variables are mandatory, and the reception one is used by the health check.

Keep `ENCRYPTION_KEY` and `ENCRYPTION_SALT` with your backups: without them certificate passwords cannot be decrypted.

### 3.4 Start and verify

```bash
npm install --legacy-peer-deps
npm run build
node dist/main
```

`GET /status` (no authentication) reports database, Redis, memory and SRI connectivity.

---

## 4. Authentication

Every request carries `Authorization: Bearer <token>`, a JWT signed by your backend.

| Claim | Required | Content |
|---|---|---|
| `tid` | Yes | Company UUID (tenant) |
| `sub` | Yes | Id of the acting user or process (recorded in the audit log) |
| `scope` | Yes | Array, or space-separated string |
| `iss` | Yes | Equal to `SERVICE_AUTH_ISSUER` |
| `aud` | Yes | Equal to `SERVICE_AUTH_AUDIENCE` |
| `iat`, `exp` | Yes | `exp - iat` ≤ 120 s |
| `jti` | Recommended | Token id (audit) |
| `crole` | Optional | User's role in the company (informative) |

| Scope | Allows |
|---|---|
| `billing:read` | Read configuration and documents, download XML and RIDE |
| `billing:emit` | Issue, synchronize and resend |
| `billing:void` | Void unauthorized documents |
| `billing:admin` | Configure company, issuers, certificates, points and webhook |

Scopes do not include one another. Request **only** what the action needs.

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
      issuer: 'my-app',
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
        "iss": "my-app", "aud": "billing-api",
        "iat": now, "exp": now + 60, "jti": str(uuid.uuid4()),
    }
    return jwt.encode(claims, PRIVATE_KEY, algorithm="RS256")
```

Take `companyId` from a membership your server **has already validated** for that user, never from unchecked client input. Keep clocks synchronized: the tolerance is 5 s.

---

## 5. API conventions

- Base URL: `https://<billing>/internal/v1`. JSON bodies, except the certificate upload.
- Requests with an `Origin` header (browser) are rejected.
- An undeclared field or query parameter returns `400`.
- Successful responses return the object directly. Errors look like this:

```json
{ "success": false, "error": "message" }
```

  For validation errors `error` is an array of strings. The error body carries **no** other data: on `409`, call `GET /referencias/{tipo}/{id}`.

- Limit: 100 requests per minute **per company and per endpoint**, on each instance. Beyond that: `429`.
- Another company's resource behaves as nonexistent (`404`).
- Error messages are returned in Spanish.

---

## 6. Onboarding a company

Run the steps in order. All use `billing:admin` and can be repeated without duplicating data.

| # | Method and path | Result |
|---|---|---|
| 1 | `PUT /tenant` | Creates or renames the tenant |
| 2 | `PUT /emisores/{ruc}` | Creates or updates the issuer |
| 3 | `POST /emisores/{ruc}/certificado` | Binds the certificate |
| 4 | `PUT /emisores/{ruc}/puntos-emision` | Creates or updates an emission point |
| 5 | `PUT /webhook` | Registers your event receiver |

### 6.1 Tenant

```json
PUT /tenant
{ "nombre": "Example Trading S.A." }
```

Returns `{ "id", "nombre", "plan", "estado" }`. It does not reactivate a suspended tenant.

### 6.2 Issuer

```json
PUT /emisores/1790012345001
{
  "razonSocial": "Example Trading S.A.",
  "direccionMatriz": "Av. Principal 123",
  "ambiente": "1",
  "nombreComercial": "Example",
  "obligadoContabilidad": true
}
```

- Required: `razonSocial` (legal name), `direccionMatriz` (head office address), `ambiente` (`"1"` or `"pruebas"` for test; `"2"` or `"produccion"` for production).
- Optional: `nombreComercial`, `obligadoContabilidad`, `contribuyenteEspecial`, `agenteRetencion`, `contribuyenteRimpe`.
- If the RUC belongs to another tenant: `409`.
- An inactive issuer is reactivated.

### 6.3 Certificate

```bash
curl -X POST "$BILLING/internal/v1/emisores/1790012345001/certificado" \
  -H "Authorization: Bearer $TOKEN" \
  -F "cert=@signature.p12" -F "password=$P12_PASSWORD"
```

Returns `201` with `{ fileName, ruc, validoHasta, diasRestantes, titular, advertencia }` (valid until, days left, holder, warning).

- Expired, not-yet-valid or wrong-password certificates are rejected.
- The service does **not** check that the holder matches the RUC: verify `titular`.
- Warn the company when `diasRestantes` is low (`advertencia` appears from 30 days).
- Do not keep the file or password in your application unless you need to.

### 6.4 Emission point

```json
PUT /emisores/1790012345001/puntos-emision
{
  "establecimiento": "001",
  "puntoEmision": "001",
  "direccionEstablecimiento": "Av. Principal 123",
  "descripcion": "Main register",
  "secuencialInicial": { "factura": 1520, "notaCredito": 30 }
}
```

- `secuencialInicial` is the **last number already used**; issuing continues from the next one. This API never moves a counter backwards.
- **Always** send `direccionEstablecimiento`. The address belongs to the establishment: creating a second point without it overwrites the address with the head office one.

### 6.5 Webhook

```json
PUT /webhook
{ "url": "https://my-app.internal/webhooks/billing" }
```

- There is one webhook per company for this API. Without `eventos` it subscribes to the four in [section 9](#9-webhooks).
- The full `secreto` (secret) is returned **only** on creation or with `"regenerarSecreto": true`. Store it encrypted, linked to the company.

### 6.6 Configuration queries (`billing:read`)

`GET /tenant` (`404` if missing), `GET /emisores` (active ones, with `tieneCertificado` and `certificadoValidoHasta`), `GET /emisores/{ruc}/puntos-emision` (with their counters).

### 6.7 Moving from test to production

Change `ambiente` to `"2"` with `PUT /emisores/{ruc}`. **Numbering is shared across environments**: use a different emission point for testing than for production. Lowering a counter requires the platform operator.

---

## 7. Issuing documents

`POST /facturas` (invoices) and `POST /notas-credito` (credit notes), scope `billing:emit`.

### 7.1 Idempotency

| Element | Rule |
|---|---|
| `Idempotency-Key` header | Required. 8 to 128 characters: letters, digits, `. _ : -` |
| `referencia.tipo` | Letters, digits, `_ . -`, 50 maximum |
| `referencia.id` | Letters, digits, `_ . : -`, 100 maximum |

- Same key and same body: nothing is issued again and the result is returned.
- Same key with a different body or document type: `422`.
- A reference allows **one active invoice and one active credit note**, even with a different key. For several partial refunds, use each refund's id.
- The reference is released when the document becomes `DEVUELTA`, `RECHAZADO`, `NO AUTORIZADO` or `ANULADO`.
- To correct a rejection use a **new key**. The old one keeps returning the old result.
- If the request fails before anything is sent to the SRI, the key is released.

### 7.2 Common fields

| Field | Required | Notes |
|---|---|---|
| `referencia` | Yes | Origin in your system |
| `fechaEmision` | Yes | Issue date, `dd/mm/yyyy`, Ecuador local date |
| `comprador` (buyer) | Yes | `tipoIdentificacion`, `identificacion`, `razonSocial`; optional `direccion`, `telefono`, `email` |
| `detalles` (lines) | Yes | At least one |
| `rucEmisor` | If there are several issuers | |
| `establecimiento`, `puntoEmision` | If there are several active points | |
| `infoAdicional` | No | `[{ "nombre", "valor" }]`. Buyer email, phone and address are added automatically |

**Do not send** `emisor`, `ambiente` or `secuencial`: the server sets them (`400`).

Each `detalles` item: `codigoPrincipal` (product code), `descripcion`, `cantidad` (quantity), `precioUnitario` (unit price), `descuento` (discount amount in dollars, not a percentage), `impuestos` (taxes); optional `codigoAuxiliar`, `detallesAdicionales` and, for invoices only, `unidadMedida`.

Each tax: `codigo`, `codigoPorcentaje`, `tarifa` (rate), `baseImponible` (tax base), `valor` (amount).

| Catalog | Common codes |
|---|---|
| Buyer id type | `04` RUC · `05` national id · `06` passport · `07` final consumer (`9999999999999`) · `08` foreign id |
| Tax | `2` VAT (IVA) · `3` ICE · `5` IRBPNR |
| VAT rate code | `0` 0% · `4` 15% · `5` 5% · `6` not subject · `7` exempt |
| Payment method | `01` no financial system · `16` debit card · `19` credit card · `20` other, through the financial system |

The current catalogs live in the database and may change.

### 7.3 Calculations (your application's responsibility)

- Line subtotal = `cantidad × precioUnitario − descuento`. The discount cannot exceed the gross amount.
- The server adds up lines and taxes to obtain totals, but takes `baseImponible` and `valor` **as you send them** and does not check that payments match.
- Round to 2 decimals and verify that the sum of `pagos[].total` equals the total including tax. If it does not, the SRI may return the document.

### 7.4 Invoice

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
      "descripcion": "Service",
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

Invoices require `pagos` (`formaPago`, `total`; optional `plazo`, `unidadTiempo`: `dias`, `meses`, `años`) and accept `guiaRemision`. The buyer id is validated; a RUC missing from the taxpayer registry is rejected when the registry responds.

### 7.5 Credit note

Uses the common fields and `detalles`, without `pagos`, plus:

```json
{
  "codDocModificado": "01",
  "numDocModificado": "001-001-000001521",
  "fechaEmisionDocSustento": "28/11/2026",
  "motivo": "Service refund"
}
```

These are the modified document's type, number and issue date, and the reason. The service does **not** verify that the modified invoice exists or that the amount is consistent: do it in your application. Use a separate reference, for example `{ "tipo": "REFUND", "id": "..." }`.

### 7.6 Responses

| HTTP | Situation | What to do |
|---|---|---|
| `201` | An SRI result was obtained | Store `claveAcceso`, `estado` and `mensajes`; **check `estado`** |
| `202` | Sent without a final answer, or queued | Do not issue again; synchronize or wait for the webhook |
| `200` + `Idempotent-Replay: true` | Already processed | Use the response |
| `400` / `404` | Invalid data or configuration | Fix and resend |
| `409` | In progress, or the reference already has a document | Query the reference |
| `422` | Key reused with different content | Fix your code |

```json
{
  "success": true,
  "claveAcceso": "<49 digits>",
  "estado": "AUTORIZADO",
  "fechaAutorizacion": "...",
  "numeroAutorizacion": "...",
  "xmlAutorizado": "<?xml ...>",
  "mensajes": []
}
```

Store `mensajes` (`identificador`, `mensaje`, `tipo`, `informacionAdicional`) when you receive them: later queries and replayed responses do not include them. Treat `numeroAutorizacion` (authorization number) as valid **only** when `estado` is `AUTORIZADO`.

### 7.7 Statuses

| `estado` | Meaning | Blocks the reference? | Action |
|---|---|---|---|
| `AUTORIZADO` | Valid document | Yes | Deliver XML and RIDE. Correct with a credit note |
| `EN PROCESO` | Received by the SRI, not yet authorized | Yes | Synchronize later |
| `PENDIENTE` | The SRI did not respond | Yes | Synchronize with `reintentar: true` |
| `INCIERTO` | Sent, but there is no local record | Yes | Verify at the SRI; needs the operator |
| `EN_COLA` | Asynchronous mode only | Yes | Query the reference |
| `DEVUELTA` | Rejected at reception | No | Fix and issue with a new key |
| `NO AUTORIZADO` | Rejected at authorization | No | Same |
| `RECHAZADO` | Rejection reported by the SRI | No | Same |
| `ANULADO` | Voided | No | None |

A failure after the number has been reserved (for example, an issuer without a certificate) can leave a gap in the numbering.

### 7.8 Normal flow

```mermaid
sequenceDiagram
    participant A as Your application
    participant B as Billing
    participant S as SRI
    A->>A: Save request and idempotency key
    A->>B: POST /facturas
    B->>B: Validate, number and sign
    B->>S: Reception and authorization
    alt The SRI responds
        S-->>B: Result
        B-->>A: 201 with claveAcceso and estado
        B--)A: Webhook authorized or rejected
    else No response
        B-->>A: 202 PENDIENTE
        A->>B: POST /sincronizar (periodic)
        B->>S: Query
        B--)A: Webhook when the status changes
    end
```

### 7.9 Asynchronous mode (`SRI_EMISION_ASYNC=true`)

Meant as a contingency; synchronous mode is recommended.

- Returns `202` with `{ mensaje, jobId, estado: "EN_COLA" }`, **without** `claveAcceso`.
- Get the result with `GET /referencias/{tipo}/{id}`.
- Business validations run in the background worker. If they fail before sending, there is **no webhook**: the reference stays without a document and the key is released after the last attempt. Watch for references that remain empty.

---

## 8. Querying, fixing and voiding

| Method and path | Scope | Purpose |
|---|---|---|
| `GET /comprobantes` | read | Filtered document list |
| `GET /referencias/{tipo}/{id}` | read | Documents of one origin (array, may be empty) |
| `GET /comprobantes/{claveAcceso}` | read | Detail with lines |
| `GET /comprobantes/{claveAcceso}/xml` | read | Authorized XML (`404` if none) |
| `GET /comprobantes/{claveAcceso}/ride` | read | PDF |
| `POST /sincronizar` | emit | Queries the SRI for unresolved documents |
| `POST /comprobantes/{claveAcceso}/reintentar` | emit | Resends the same signed XML |
| `POST /comprobantes/{claveAcceso}/anular` | void | Voids an unauthorized document |

### 8.1 Listing

Filters: `estado`, `tipoComprobante` (`01`, `04`), `fechaDesde` and `fechaHasta` (`YYYY-MM-DD`), `identificacionComprador`, `rucEmisor`, `establecimiento`, `puntoEmision`, `limit` (default 20, maximum 100) and `cursor`.

Returns `{ data, meta, nextCursor, hasMore }`. **Paginate with `cursor`** using `nextCursor`; the `page` parameter does not move through results. `meta.total` is present only without a cursor. In list and detail responses the field is named `numAutorizacion`.

The RIDE is generated for any status: give it to the customer **only** when the document is `AUTORIZADO`.

### 8.2 Synchronization

```json
POST /sincronizar
{ "reintentar": true, "limite": 50 }
```

Checks the tenant's `PENDIENTE`, `EN PROCESO` and `DEVUELTA` documents. Optional fields: `rucEmisor`, `reintentar`, `limite` (1 to 500; default 200). With `reintentar: true` it resends those the SRI does not have, **including returned ones** that have not been replaced.

Returns `{ procesados, actualizados, reintentados, errores, detalle }`.

**There is no automatic job**: your application must call it, for example every 5 to 15 minutes, for each company with unresolved documents. Use a moderate `limite` because the call is synchronous.

### 8.3 Resending

Accepts `DEVUELTA`, `RECHAZADO`, `PENDIENTE` and `EN PROCESO`. It resends the XML unchanged, so it helps with temporary failures, not with wrong data. Returns `{ claveAcceso, estado, fechaAutorizacion?, mensaje, errores? }`.

### 8.4 Voiding

- An `AUTORIZADO` document cannot be voided: issue a credit note.
- Final consumer invoices cannot be voided.
- The deadline is the 7th of the month after issuing (or the next business day).
- Voiding **changes the status in billing only; it neither queries nor informs the SRI**. Before voiding a `PENDIENTE` or `EN PROCESO` document, synchronize and confirm the SRI did not authorize it.

---

## 9. Webhooks

| Event | When | Data besides the common fields |
|---|---|---|
| `comprobante.autorizado` | Becomes `AUTORIZADO` | `fechaAutorizacion`, `numeroAutorizacion` |
| `comprobante.rechazado` | The SRI rejects it | `estado`, `mensajes` |
| `comprobante.anulado` | It is voided | `estadoAnterior` |
| `comprobante.persistencia_fallida` | It could not be saved after sending | `error` |

Common fields: `tenantId`, `emisorId`, `claveAcceso`, `tipoComprobante` and `referencia` (when present). The rest may vary with the event's source: rely on the common ones and query for the others.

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

Headers: `X-Webhook-Signature`, `X-Webhook-Event`, `X-Webhook-Attempt`.

### 9.1 Verification

The signature is the hex HMAC-SHA256 of the **raw body**, using the full secret (including `whsec_`) of the company in `payload.tenantId`.

```js
import express from 'express';
import { createHmac, timingSafeEqual } from 'node:crypto';

app.post('/webhooks/billing', express.raw({ type: 'application/json' }), async (req, res) => {
  const event = JSON.parse(req.body.toString('utf8'));
  const secret = await findWebhookSecret(event.payload.tenantId);
  if (!secret) return res.sendStatus(401);

  const expected = Buffer.from(createHmac('sha256', secret).update(req.body).digest('hex'));
  const received = Buffer.from(req.get('X-Webhook-Signature') ?? '');
  if (received.length !== expected.length || !timingSafeEqual(received, expected)) {
    return res.sendStatus(401);
  }

  await saveEvent(event);          // store now, process later
  res.sendStatus(204);
});
```

Register this endpoint before any global JSON parser so the raw body is preserved.

### 9.2 Delivery rules

- Answer `2xx` quickly (30 s limit per attempt) and process afterwards.
- There are **3 attempts**, waiting 3 s and then 6 s. If your receiver is down longer, the event **is lost**.
- Duplicates are possible: deduplicate by `evento` + `claveAcceso`.
- Order is not guaranteed and an event may arrive **before** the issuing response: find your record by `referencia`.
- A webhook is a notification. Queries are the source of truth.

---

## 10. Implementing your side

### 10.1 Minimum data

```
company_billing   (company_id UUID PK, encrypted webhook_secret, configured_at)

invoice_request   (id, company_id, document_type, source_type, source_id,
                   idempotency_key, request_body, billing_status,
                   access_key, sri_messages, created_at, updated_at)
                  UNIQUE (company_id, idempotency_key)
```

Also prevent two **active** requests for the same `(company_id, document_type, source_type, source_id)`.

### 10.2 Issuing algorithm

1. Check that the user may invoice for that company.
2. Calculate the document and **save** the request (body and key) before calling.
3. Call with the stored key and body, signing a new token.
4. Act on the response:

| Response | Action |
|---|---|
| `201`, `200`, `202` with `claveAcceso` | Store access key and status |
| `202` or `200` with `jobId` | Mark as queued and query the reference |
| Network error, timeout, `500`, `429` | Retry with backoff, **same key and same body** |
| `409` | Query the reference. If empty, retry later with the same key |
| `400`, `404`, `403` | Do not retry blindly: fix data or configuration |
| `422` | A bug on your side: the key was reused |

An interrupted request may answer `409` for a while; after 15 minutes it is considered abandoned.

### 10.3 Periodic jobs

- Synchronize every company that has documents without a final status.
- Reconcile requests without `access_key` using `GET /referencias`.
- Watch certificate expiry.
- Alert on `INCIERTO` and `comprobante.persistencia_fallida`.

### 10.4 Business rules

- Reversing a charge that has an authorized invoice requires a credit note.
- A tenant suspended by the platform can **read**, but cannot issue or configure (`TENANT_INACTIVE`).
- Show SRI messages to the user so they can correct the data.

---

## 11. Go-live checklist

**Security**
- [ ] Billing on a private network only, with TLS towards your application.
- [ ] Private key in a secrets manager, only in your backend.
- [ ] `SERVE_PUBLIC_FILES=false` and superadmin password changed.
- [ ] RLS enabled.
- [ ] Backups of database, certificates, XML and encryption keys tested.

**Tests against `celcer`**
- [ ] Authorized invoice and authorized credit note.
- [ ] Returned document, corrected and reissued with a new key.
- [ ] Retry with the same key without duplicating.
- [ ] Lost connection: stays pending and is resolved by synchronizing.
- [ ] Webhook verified; invalid signature rejected.
- [ ] One company cannot see another's data (`404`).
- [ ] XML and RIDE downloadable.

**Switching to production**
- [ ] SRI approval and a valid certificate.
- [ ] Issuer in environment `"2"` and a production emission point with its counter.
- [ ] `PROVEEDOR_RUC` configured.

---

## 12. Errors

| HTTP | Message or cause | Solution |
|---|---|---|
| `401` | Service authentication not configured | Set `SERVICE_AUTH_PUBLIC_KEY` |
| `401` | Token missing, invalid, expired or too long-lived | Check signature, `iss`, `aud`, `exp` and clock |
| `401` | Missing actor or valid tenant | Include `sub` and `tid` (UUID) |
| `403` | Missing scopes | Add the required `scope` |
| `403` | `TENANT_NOT_PROVISIONED` | Run `PUT /tenant` |
| `403` | `TENANT_INACTIVE` | Contact the operator |
| `400` | No issuer, several issuers or several points | Configure, or send `rucEmisor`, `establecimiento`, `puntoEmision` |
| `400` | Invalid buyer id or catalog codes | Fix the data |
| `400` | Issuer without a certificate | Upload the certificate |
| `404` | Issuer or document not found (or another company's) | Check identifiers |
| `409` | RUC in another account | A RUC belongs to one tenant |
| `413` | Certificate larger than 5 MB | Use a valid file |
| `429` | Request limit | Wait and retry |

---

## 13. Known limitations

- One public key, `iss` and `aud` per instance. Rotating the key requires coordinating both sides.
- The internal API only issues invoices and credit notes.
- A service token can be reused until it expires (120 s maximum).
- Webhook URLs are not filtered against internal addresses: restrict who can configure them.
- Webhooks are retried for only a few seconds and there is no automatic synchronization.
- An `INCIERTO` without a local record keeps the reference locked until the operator resolves it.
- A `409` body does not return the access key.
- The list is paginated by cursor only.
- XML files and certificates are stored on local disk; the `.p12` is also stored in the database.
- The request limit is counted per instance.
- Deactivating an emission point may take up to 5 minutes to apply.
