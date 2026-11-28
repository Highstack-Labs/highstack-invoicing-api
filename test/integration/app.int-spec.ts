/**
 * Aplicación completa contra PostgreSQL (con RLS) y Redis reales. Solo se
 * simulan los servicios externos del SRI. La firma XAdES es real.
 *
 *   TEST_DATABASE_URL=...  TEST_REDIS_PORT=56379
 */
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import * as bcrypt from 'bcrypt';
import Redis from 'ioredis';
import { createHmac, generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { crearP12 } from '../helpers/p12';
import {
  ADMIN_URL,
  APP_PASSWORD,
  APP_ROLE,
  createAppRole,
  createDatabase,
  dropDatabase,
  runSql,
  TestDatabase,
  withClient,
} from './db';

const REDIS_PORT = process.env.TEST_REDIS_PORT;
const suite = ADMIN_URL && REDIS_PORT ? describe : describe.skip;

const hoy = () => {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getDate())}/${p(d.getMonth() + 1)}/${d.getFullYear()}`;
};

async function eventually(check: () => boolean, ms = 15000): Promise<void> {
  const limit = Date.now() + ms;
  while (!check()) {
    if (Date.now() > limit) throw new Error('No ocurrió a tiempo');
    await new Promise((r) => setTimeout(r, 50));
  }
}

suite('Aplicación completa: dos clínicas', () => {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const jwt = new JwtService({});
  const previousEnv = { ...process.env };

  const A = { id: randomUUID(), ruc: '0924383631001', nombre: 'Clínica A' };
  const B = { id: randomUUID(), ruc: '1790016919001', nombre: 'Clínica B' };
  type Clinica = typeof A;

  let db: TestDatabase;
  let dir: string;
  let app: INestApplication;
  let hooks: Server;
  const recibidos: Array<{ path: string; body: string; firma: string }> = [];

  /** SRI simulado. */
  const soap = {
    enviarYAutorizar: jest.fn(),
    autorizarComprobante: jest.fn(),
    validarComprobante: jest.fn(),
  };
  const autoriza = () =>
    soap.enviarYAutorizar.mockImplementation(
      async (xml: string, claveAcceso: string) => ({
        success: true,
        claveAcceso,
        estado: 'AUTORIZADO',
        numeroAutorizacion: claveAcceso,
        fechaAutorizacion: new Date().toISOString(),
        xmlAutorizado: xml,
        mensajes: [],
      }),
    );

  const as = (c: Clinica) => ({
    Authorization: `Bearer ${jwt.sign(
      {
        sub: `usuario-${c.nombre}`,
        tid: c.id,
        scope: 'billing:read billing:emit billing:admin billing:void',
      },
      {
        privateKey,
        algorithm: 'RS256',
        issuer: 'medical-api',
        audience: 'billing-api',
        expiresIn: 60,
      },
    )}`,
  });
  const http = () => request(app.getHttpServer());

  const factura = (pago: string, extra: Record<string, unknown> = {}) => ({
    referencia: { tipo: 'PATIENT_PAYMENT', id: pago },
    fechaEmision: hoy(),
    comprador: {
      tipoIdentificacion: '05',
      identificacion: '1710034065',
      razonSocial: 'Juan Paciente',
      email: 'paciente@example.com',
    },
    detalles: [
      {
        codigoPrincipal: 'CONS',
        descripcion: 'Consulta odontológica',
        cantidad: 1,
        precioUnitario: 40,
        descuento: 0,
        impuestos: [
          {
            codigo: '2',
            codigoPorcentaje: '0',
            tarifa: 0,
            baseImponible: 40,
            valor: 0,
          },
        ],
      },
    ],
    pagos: [{ formaPago: '01', total: 40 }],
    ...extra,
  });
  const emitir = (c: Clinica, key: string, body: object) =>
    http()
      .post('/internal/v1/facturas')
      .set(as(c))
      .set('Idempotency-Key', key)
      .send(body);

  const secrets: Record<string, string> = {};

  beforeAll(async () => {
    db = await createDatabase('mt_app');
    await runSql(db, 'migrations/001_multitenant.sql');
    await runSql(db, 'migrations/002_rls.sql');
    await createAppRole(db);

    const redis = new Redis({ port: Number(REDIS_PORT), lazyConnect: true });
    await redis.connect();
    await redis.flushall();
    await redis.quit();

    hooks = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        recibidos.push({
          path: req.url!,
          body,
          firma: String(req.headers['x-webhook-signature']),
        });
        res.end('ok');
      });
    });
    await new Promise<void>((r) => hooks.listen(0, '127.0.0.1', r));

    dir = mkdtempSync(join(tmpdir(), 'facturacion-app-'));
    mkdirSync(join(dir, 'pdfs', 'others'), { recursive: true });
    writeFileSync(join(dir, 'pdfs', 'others', 'privado.pdf'), 'datos');

    Object.assign(process.env, {
      NODE_ENV: 'test',
      PORT: '3999',
      PUBLIC_URL: 'http://localhost:3999',
      CARBONE_API: 'http://127.0.0.1:1',
      SRI_RECEPTION_WSDL: 'http://127.0.0.1:1/r?wsdl',
      SRI_AUTHORIZATION_WSDL: 'http://127.0.0.1:1/a?wsdl',
      SRI_EMISION_ASYNC: 'false',
      SRI_REQUEST_DELAY_MS: '0',
      JWT_SECRET: 'secreto-de-usuarios-para-pruebas-0001',
      ENCRYPTION_KEY: 'clave-de-cifrado-para-pruebas',
      ENCRYPTION_SALT: 'sal',
      TEMPLATES_DIR: join(dir, 'templates'),
      PDFS_DIR: join(dir, 'pdfs'),
      CERTS_DIR: join(dir, 'certs'),
      XMLS_DIR: join(dir, 'xmls'),
      DB_HOST: db.host,
      DB_PORT: String(db.port),
      DB_NAME: db.name,
      DB_USER: APP_ROLE,
      DB_PASSWORD: APP_PASSWORD,
      DB_SSL: 'false',
      DB_RLS_ENABLED: 'true',
      REDIS_HOST: '127.0.0.1',
      REDIS_PORT,
      REDIS_PASSWORD: '',
      REDIS_DB: '0',
      SERVICE_AUTH_PUBLIC_KEY: Buffer.from(publicKey).toString('base64'),
      THROTTLE_LIMIT: '1000',
    });
    delete process.env.SERVE_PUBLIC_FILES;

    // Se carga después de definir el entorno (require: Jest no admite import())
    /* eslint-disable @typescript-eslint/no-require-imports */
    const { AppModule } = require('../../src/app.module');
    const {
      SriSoapClient,
    } = require('../../src/modules/sri/services/sri-soap.client');
    const {
      ContribuyenteCatastroService,
    } = require('../../src/modules/sri/services/contribuyente-catastro.service');
    const {
      AllExceptionsFilter,
    } = require('../../src/common/filters/http-exception.filter');
    /* eslint-enable @typescript-eslint/no-require-imports */

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(SriSoapClient)
      .useValue(soap)
      .overrideProvider(ContribuyenteCatastroService)
      .useValue({ validarCompradorEnEmision: async () => null })
      .compile();
    app = moduleRef.createNestApplication({ logger: ['error'] });
    app.useGlobalPipes(
      new ValidationPipe({
        transform: true,
        whitelist: true,
        forbidNonWhitelisted: true,
      }),
    );
    app.useGlobalFilters(new AllExceptionsFilter());
    await app.init();
    autoriza();
  });

  afterAll(async () => {
    const cache: any = app?.get(CACHE_MANAGER, { strict: false });
    await app?.close();
    const stores = cache?.stores ?? [cache?.store];
    for (const store of stores) {
      await (store?.client ?? store?.opts?.store?.client)?.quit?.();
    }
    if (hooks) await new Promise((r) => hooks.close(r));
    await dropDatabase(db);
    if (dir) rmSync(dir, { recursive: true, force: true });
    process.env = previousEnv;
  });

  describe('1. alta de las clínicas', () => {
    it('antes de aprovisionar no se puede operar', async () => {
      await http().get('/internal/v1/emisores').set(as(A)).expect(403);
    });

    it.each([A, B])('$nombre crea su tenant con su propio id', async (c) => {
      const res = await http()
        .put('/internal/v1/tenant')
        .set(as(c))
        .send({ nombre: c.nombre })
        .expect(200);
      expect(res.body).toMatchObject({ id: c.id, estado: 'ACTIVO' });
    });

    it.each([A, B])('$nombre configura su emisor', async (c) => {
      const res = await http()
        .put(`/internal/v1/emisores/${c.ruc}`)
        .set(as(c))
        .send({
          razonSocial: c.nombre,
          direccionMatriz: 'Quito',
          ambiente: '1',
        })
        .expect(200);
      expect(res.body.tenantId).toBe(c.id);
    });

    it('B no puede apropiarse del RUC de A', async () => {
      await http()
        .put(`/internal/v1/emisores/${A.ruc}`)
        .set(as(B))
        .send({ razonSocial: 'B', direccionMatriz: 'Q', ambiente: '1' })
        .expect(409);
    });

    it.each([A, B])('$nombre sube su certificado', async (c) => {
      const res = await http()
        .post(`/internal/v1/emisores/${c.ruc}/certificado`)
        .set(as(c))
        .attach('cert', crearP12('clave-p12', { cn: c.nombre }), 'firma.p12')
        .field('password', 'clave-p12')
        .expect(201);
      expect(res.body.titular).toBe(c.nombre);
    });

    it('B no puede subir un certificado al emisor de A', async () => {
      await http()
        .post(`/internal/v1/emisores/${A.ruc}/certificado`)
        .set(as(B))
        .attach('cert', crearP12('x'), 'firma.p12')
        .field('password', 'x')
        .expect(404);
    });

    it.each([A, B])('$nombre configura su punto de emisión', async (c) => {
      await http()
        .put(`/internal/v1/emisores/${c.ruc}/puntos-emision`)
        .set(as(c))
        .send({
          establecimiento: '001',
          puntoEmision: '001',
          secuencialInicial: { factura: c === A ? 100 : 500 },
        })
        .expect(200);
    });

    it.each([
      [A, '/a'],
      [B, '/b'],
    ])('registra el webhook de la clínica', async (c, path) => {
      const { port } = hooks.address() as AddressInfo;
      const res = await http()
        .put('/internal/v1/webhook')
        .set(as(c))
        .send({ url: `http://127.0.0.1:${port}${path}` })
        .expect(200);
      expect(res.body.secreto).toMatch(/^whsec_[0-9a-f]{48}$/);
      secrets[path] = res.body.secreto;
    });
  });

  describe('2. emisión y aislamiento', () => {
    let claveA: string;
    let claveB: string;

    it('A emite una factura firmada con SU certificado y su numeración', async () => {
      const res = await emitir(A, 'pago-a-0001', factura('pago-a-1')).expect(
        201,
      );
      expect(res.body.estado).toBe('AUTORIZADO');
      claveA = res.body.claveAcceso;

      expect(claveA.substring(10, 23)).toBe(A.ruc);
      expect(claveA.substring(30, 39)).toBe('000000101');
      const [xml] = soap.enviarYAutorizar.mock.calls.at(-1)!;
      expect(xml).toContain(`<ruc>${A.ruc}</ruc>`);
      expect(xml).toContain(`<razonSocial>${A.nombre}</razonSocial>`);
      expect(xml).toMatch(/<ds:SignatureValue[ >]/);
    });

    it('B emite con su propia numeración', async () => {
      const res = await emitir(B, 'pago-b-0001', factura('pago-a-1')).expect(
        201,
      );
      claveB = res.body.claveAcceso;
      expect(claveB.substring(10, 23)).toBe(B.ruc);
      expect(claveB.substring(30, 39)).toBe('000000501');
    });

    it('repetir la petición no emite otra vez', async () => {
      const antes = soap.enviarYAutorizar.mock.calls.length;
      const body = factura('pago-a-1');

      const res = await emitir(A, 'pago-a-0001', body).expect(200);

      expect(res.headers['idempotent-replay']).toBe('true');
      expect(res.body.claveAcceso).toBe(claveA);
      expect(soap.enviarYAutorizar).toHaveBeenCalledTimes(antes);
    });

    it('el mismo pago con otra clave de idempotencia → 409', async () => {
      await emitir(A, 'pago-a-otra-clave', factura('pago-a-1')).expect(409);
    });

    it('la misma clave con otro contenido → 422', async () => {
      await emitir(A, 'pago-a-0001', factura('pago-distinto')).expect(422);
    });

    it('A no puede emitir con el RUC de B', async () => {
      const antes = soap.enviarYAutorizar.mock.calls.length;
      await emitir(
        A,
        'intruso-0001',
        factura('x', { rucEmisor: B.ruc }),
      ).expect(404);
      expect(soap.enviarYAutorizar).toHaveBeenCalledTimes(antes);
    });

    it.each([
      ['detalle', ''],
      ['XML', '/xml'],
      ['RIDE', '/ride'],
    ])('B no puede ver el %s de A', async (_n, sufijo) => {
      await http()
        .get(`/internal/v1/comprobantes/${claveA}${sufijo}`)
        .set(as(B))
        .expect(404);
    });

    it.each(['anular', 'reintentar'])(
      'B no puede %s lo de A',
      async (accion) => {
        await http()
          .post(`/internal/v1/comprobantes/${claveA}/${accion}`)
          .set(as(B))
          .expect(404);
      },
    );

    it('cada clínica lista y busca solo lo suyo', async () => {
      const lista = await http()
        .get('/internal/v1/comprobantes')
        .set(as(B))
        .expect(200);
      expect(lista.body.data.map((c: any) => c.claveAcceso)).toEqual([claveB]);

      const porRuc = await http()
        .get(`/internal/v1/comprobantes?rucEmisor=${A.ruc}`)
        .set(as(B))
        .expect(200);
      expect(porRuc.body.data).toEqual([]);

      const ref = await http()
        .get('/internal/v1/referencias/PATIENT_PAYMENT/pago-a-1')
        .set(as(A))
        .expect(200);
      expect(ref.body.map((c: any) => c.claveAcceso)).toEqual([claveA]);
    });

    it('A obtiene su detalle, XML y RIDE', async () => {
      const detalle = await http()
        .get(`/internal/v1/comprobantes/${claveA}`)
        .set(as(A))
        .expect(200);
      expect(detalle.body).toMatchObject({
        referencia: { tipo: 'PATIENT_PAYMENT', id: 'pago-a-1' },
        total: 40,
      });

      const xml = await http()
        .get(`/internal/v1/comprobantes/${claveA}/xml`)
        .set(as(A))
        .expect(200);
      expect(xml.text).toContain(claveA);

      const pdf = await http()
        .get(`/internal/v1/comprobantes/${claveA}/ride`)
        .set(as(A))
        .buffer(true)
        .parse((res, done) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => done(null, Buffer.concat(chunks)));
        })
        .expect(200);
      expect(pdf.body.subarray(0, 5).toString()).toBe('%PDF-');
    });

    it('cada clínica recibe solo sus webhooks, firmados con su secreto', async () => {
      await eventually(
        () =>
          recibidos.some((r) => r.path === '/a') &&
          recibidos.some((r) => r.path === '/b'),
      );
      for (const { path, body, firma } of recibidos) {
        const { payload, evento } = JSON.parse(body);
        const owner = path === '/a' ? A : B;
        expect(payload.tenantId).toBe(owner.id);
        expect(evento).toBe('comprobante.autorizado');
        expect(payload.referencia.tipo).toBe('PATIENT_PAYMENT');
        expect(firma).toBe(
          createHmac('sha256', secrets[path]).update(body).digest('hex'),
        );
      }
    });

    it('emite una nota de crédito sobre su factura', async () => {
      const { pagos, ...base } = factura('devolucion-1');
      void pagos;
      const res = await http()
        .post('/internal/v1/notas-credito')
        .set(as(A))
        .set('Idempotency-Key', 'nc-a-00000001')
        .send({
          ...base,
          codDocModificado: '01',
          numDocModificado: '001-001-000000101',
          fechaEmisionDocSustento: hoy(),
          motivo: 'Devolución',
        })
        .expect(201);
      expect(res.body.estado).toBe('AUTORIZADO');
      expect(res.body.claveAcceso.substring(8, 10)).toBe('04');
    });
  });

  describe('3. concurrencia y fallos del SRI', () => {
    it('8 emisiones simultáneas obtienen 8 números distintos', async () => {
      const res = await Promise.all(
        Array.from({ length: 8 }, (_, i) =>
          emitir(A, `lote-a-${i}-0000`, factura(`lote-${i}`)),
        ),
      );
      expect(res.map((r) => r.status)).toEqual(Array(8).fill(201));
      const numeros = res.map((r) => r.body.claveAcceso.substring(30, 39));
      expect(new Set(numeros).size).toBe(8);
    });

    it('6 peticiones idénticas simultáneas emiten una sola vez', async () => {
      const antes = soap.enviarYAutorizar.mock.calls.length;
      const body = factura('doble-clic');

      const res = await Promise.all(
        Array.from({ length: 6 }, () => emitir(A, 'doble-clic-0001', body)),
      );

      const estados = res.map((r) => r.status);
      expect(estados.filter((s) => s === 201)).toHaveLength(1);
      expect(estados.every((s) => [200, 201, 409].includes(s))).toBe(true);
      expect(soap.enviarYAutorizar).toHaveBeenCalledTimes(antes + 1);
    });

    it('SRI sin respuesta → PENDIENTE, sin reemisión, y se sincroniza', async () => {
      soap.enviarYAutorizar.mockRejectedValueOnce(new Error('SRI timeout'));
      const body = factura('timeout-1');

      const primera = await emitir(A, 'timeout-0001', body).expect(202);
      expect(primera.body.estado).toBe('PENDIENTE');
      const clave = primera.body.claveAcceso;
      const envios = soap.enviarYAutorizar.mock.calls.length;

      await emitir(A, 'timeout-0001', body).expect(200);
      await emitir(A, 'timeout-0002', body).expect(409);
      expect(soap.enviarYAutorizar).toHaveBeenCalledTimes(envios);

      soap.autorizarComprobante.mockResolvedValue({
        autorizaciones: {
          autorizacion: {
            estado: 'AUTORIZADO',
            numeroAutorizacion: clave,
            fechaAutorizacion: new Date().toISOString(),
          },
        },
      });
      const sync = await http()
        .post('/internal/v1/sincronizar')
        .set(as(A))
        .send({})
        .expect(200);
      expect(sync.body.detalle.map((d: any) => d.claveAcceso)).toEqual([clave]);

      const despues = await http()
        .get(`/internal/v1/comprobantes/${clave}`)
        .set(as(A))
        .expect(200);
      expect(despues.body.estado).toBe('AUTORIZADO');
    });

    it('sincronizar desde B no toca lo pendiente de A', async () => {
      soap.enviarYAutorizar.mockRejectedValueOnce(new Error('SRI timeout'));
      await emitir(A, 'timeout-0003', factura('timeout-3')).expect(202);

      const sync = await http()
        .post('/internal/v1/sincronizar')
        .set(as(B))
        .send({})
        .expect(200);
      expect(sync.body.procesados).toBe(0);
    });

    it('un rechazo del SRI permite volver a facturar el mismo pago', async () => {
      soap.enviarYAutorizar.mockImplementationOnce(async (_x, claveAcceso) => ({
        success: false,
        claveAcceso,
        estado: 'DEVUELTA',
        mensajes: [{ identificador: '35', mensaje: 'XML', tipo: 'ERROR' }],
      }));
      const body = factura('rechazada-1');

      const primera = await emitir(A, 'rechazo-0001', body).expect(201);
      expect(primera.body.estado).toBe('DEVUELTA');

      const segunda = await emitir(A, 'rechazo-0002', body).expect(201);
      expect(segunda.body.estado).toBe('AUTORIZADO');
    });

    it('en la base cada comprobante quedó en su tenant', async () => {
      const filas = await withClient(db, (c) =>
        c.query(
          `SELECT c.tenant_id, substring(c.clave_acceso, 11, 13) AS ruc
           FROM comprobantes c`,
        ),
      );
      expect(filas.rowCount).toBeGreaterThan(10);
      for (const f of filas.rows) {
        expect(f.ruc).toBe(f.tenant_id === A.id ? A.ruc : B.ruc);
      }
    });

    it('la auditoría registra el actor del sistema clínico', async () => {
      const filas = await withClient(db, (c) =>
        c.query(
          `SELECT DISTINCT tenant_id, metadata->>'actorExterno' AS actor
           FROM auditoria WHERE metadata ? 'actorExterno'`,
        ),
      );
      expect(filas.rows).toContainEqual({
        tenant_id: A.id,
        actor: `usuario-${A.nombre}`,
      });
    });
  });

  describe('3b. emisión asíncrona (cola real BullMQ)', () => {
    beforeAll(() => (process.env.SRI_EMISION_ASYNC = 'true'));
    afterAll(() => (process.env.SRI_EMISION_ASYNC = 'false'));

    const comprobanteDe = async (pago: string) => {
      const res = await http()
        .get(`/internal/v1/referencias/PATIENT_PAYMENT/${pago}`)
        .set(as(A));
      return res.body[0];
    };
    const hasta = async (check: () => Promise<boolean>) => {
      const limite = Date.now() + 20000;
      while (!(await check())) {
        if (Date.now() > limite) throw new Error('No ocurrió a tiempo');
        await new Promise((r) => setTimeout(r, 100));
      }
    };

    it('el worker emite dentro del tenant y completa la idempotencia', async () => {
      const body = factura('async-1');

      const res = await emitir(A, 'async-a-0001', body).expect(202);
      expect(res.body).toMatchObject({ estado: 'EN_COLA' });

      await hasta(
        async () => (await comprobanteDe('async-1'))?.estado === 'AUTORIZADO',
      );
      const guardado = await comprobanteDe('async-1');
      expect(guardado.claveAcceso.substring(10, 23)).toBe(A.ruc);

      const repetida = await emitir(A, 'async-a-0001', body).expect(200);
      expect(repetida.body).toMatchObject({
        estado: 'AUTORIZADO',
        claveAcceso: guardado.claveAcceso,
      });
    });

    it('un fallo tras enviar NO se reintenta (no duplica la factura)', async () => {
      const antes = soap.enviarYAutorizar.mock.calls.length;
      soap.enviarYAutorizar.mockRejectedValueOnce(new Error('SRI timeout'));
      const body = factura('async-timeout');

      await emitir(A, 'async-a-0002', body).expect(202);
      await hasta(
        async () =>
          (await comprobanteDe('async-timeout'))?.estado === 'PENDIENTE',
      );
      // Margen superior al primer reintento de la cola (2 s)
      await new Promise((r) => setTimeout(r, 4000));

      expect(soap.enviarYAutorizar).toHaveBeenCalledTimes(antes + 1);
      const repetida = await emitir(A, 'async-a-0002', body).expect(200);
      expect(repetida.body.estado).toBe('PENDIENTE');
      await emitir(A, 'async-a-0003', body).expect(409);
    });
  });

  describe('4. usuarios locales y recursos compartidos', () => {
    let token: string;

    beforeAll(async () => {
      await withClient(db, async (c) =>
        c.query(
          `INSERT INTO usuarios (email, password_hash, rol, tenant_id)
           VALUES ('admin-b@test.ec', $1, 'ADMIN', $2)`,
          [await bcrypt.hash('Clave-segura-1', 4), B.id],
        ),
      );
      const res = await http()
        .post('/auth/login')
        .send({ email: 'admin-b@test.ec', password: 'Clave-segura-1' })
        .expect(200);
      token = res.body.accessToken;
    });
    const usuario = (url: string) =>
      http().get(url).set('Authorization', `Bearer ${token}`);

    it('un ADMIN de B solo lista lo de B', async () => {
      const res = await usuario('/sri/comprobantes').expect(200);
      expect(res.body.data).toHaveLength(1);
      expect(res.body.data[0].rucEmisor).toBe(B.ruc);
    });

    it('solo ve sus emisores y certificados', async () => {
      const emisores = await usuario('/emisores').expect(200);
      expect(emisores.body.data.map((e: any) => e.ruc)).toEqual([B.ruc]);

      const certs = await usuario('/certificates/list-certs').expect(200);
      expect(certs.body.data.certificates.map((c: any) => c.emisorRuc)).toEqual(
        [B.ruc],
      );
    });

    it('no accede a comprobantes de A', async () => {
      const claves = await withClient(db, (c) =>
        c.query(
          'SELECT clave_acceso FROM comprobantes WHERE tenant_id = $1 LIMIT 1',
          [A.id],
        ),
      );
      // Con RLS el emisor ajeno es invisible: 404, ni revela que existe
      await usuario(`/sri/comprobantes/${claves.rows[0].clave_acceso}`).expect(
        404,
      );
    });

    it.each(['/templates', '/images/list', '/tenants'])(
      'no gestiona recursos de plataforma (%s)',
      async (url) => {
        await usuario(url).expect(403);
      },
    );

    it('su token de usuario no sirve en la API interna', async () => {
      await usuario('/internal/v1/comprobantes').expect(401);
    });

    it('el token de servicio no sirve en las rutas de usuario', async () => {
      await http().get('/sri/comprobantes').set(as(A)).expect(401);
    });

    it('los archivos ya no se sirven sin autenticación', async () => {
      await http().get('/pdfs/others/privado.pdf').expect(404);
    });

    it('al suspender la clínica no emite, pero conserva la lectura', async () => {
      await withClient(db, (c) =>
        c.query(`UPDATE tenants SET estado = 'SUSPENDIDO' WHERE id = $1`, [
          B.id,
        ]),
      );
      await emitir(B, 'suspendida-001', factura('s-1')).expect(403);
      await http().get('/internal/v1/comprobantes').set(as(B)).expect(200);
      await usuario('/sri/comprobantes').expect(401);
    });
  });
});
