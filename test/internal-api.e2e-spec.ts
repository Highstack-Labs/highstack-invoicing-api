import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { ThrottlerModule } from '@nestjs/throttler';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import request from 'supertest';
import { InternalBillingController } from '../src/modules/internal-api/internal-billing.controller';
import { InternalConfigController } from '../src/modules/internal-api/internal-config.controller';
import { InternalBillingService } from '../src/modules/internal-api/internal-billing.service';
import { InternalProvisioningService } from '../src/modules/internal-api/internal-provisioning.service';
import { JwtAuthGuard } from '../src/modules/auth/guards/jwt-auth.guard';
import { RolesGuard } from '../src/modules/auth/guards/roles.guard';
import { AppThrottlerGuard } from '../src/modules/service-auth/throttler.guards';
import { TenantContextInterceptor } from '../src/common/tenant/tenant-context.interceptor';
import { TenantContext } from '../src/common/tenant/tenant-context';
import { AllExceptionsFilter } from '../src/common/filters/http-exception.filter';
import { DatabaseService } from '../src/database/database.service';

/** API interna con guards, pipes, filtro e interceptor reales. */
describe('API interna (HTTP)', () => {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const TENANT_A = randomUUID();
  const TENANT_B = randomUUID();
  const CLAVE = '4'.repeat(49);
  const jwt = new JwtService({});
  const THROTTLE_LIMIT = 40;

  let app: INestApplication;
  let billing: Record<string, jest.Mock>;
  let provisioning: Record<string, jest.Mock>;
  /** Alcance de datos observado dentro de cada llamada al servicio. */
  let scopes: Array<string | null>;

  const observe = <T>(value: T) =>
    jest.fn(async () => {
      await new Promise((r) => setTimeout(r, 3));
      scopes.push(TenantContext.tenantFilter());
      return value;
    });

  const token = (
    tid: string,
    scope: string[] = [
      'billing:read',
      'billing:emit',
      'billing:admin',
      'billing:void',
    ],
  ) =>
    jwt.sign(
      { sub: 'user-clinica', tid, scope },
      {
        privateKey,
        algorithm: 'RS256',
        issuer: 'medical-api',
        audience: 'billing-api',
        expiresIn: 60,
      },
    );
  const as = (tid: string, scope?: string[]) => ({
    Authorization: `Bearer ${token(tid, scope)}`,
  });

  const factura = () => ({
    referencia: { tipo: 'PATIENT_PAYMENT', id: 'pago-1' },
    fechaEmision: '26/11/2026',
    comprador: {
      tipoIdentificacion: '05',
      identificacion: '1710034065',
      razonSocial: 'Paciente',
    },
    detalles: [
      {
        codigoPrincipal: 'S1',
        descripcion: 'Consulta',
        cantidad: 1,
        precioUnitario: 30,
        descuento: 0,
        impuestos: [
          {
            codigo: '2',
            codigoPorcentaje: '0',
            tarifa: 0,
            baseImponible: 30,
            valor: 0,
          },
        ],
      },
    ],
    pagos: [{ formaPago: '01', total: 30 }],
  });

  beforeEach(async () => {
    scopes = [];
    billing = {
      emitirFactura: observe({
        situacion: 'creado',
        resultado: { estado: 'AUTORIZADO' },
      }),
      emitirNotaCredito: observe({ situacion: 'creado', resultado: {} }),
      listar: observe({ data: [] }),
      obtener: observe({ claveAcceso: CLAVE }),
      obtenerXml: observe('<xml/>'),
      obtenerRide: observe(Buffer.from('%PDF-1.7')),
      porReferencia: observe([]),
      reintentar: observe({}),
      anular: observe({}),
      sincronizar: observe({ procesados: 0 }),
    };
    provisioning = {
      upsertTenant: observe({ id: TENANT_A }),
      getTenant: observe({ id: TENANT_A }),
      listarEmisores: observe([]),
      upsertEmisor: observe({}),
      subirCertificado: observe({ fileName: 'a.p12' }),
      listarPuntos: observe([]),
      upsertPunto: observe({}),
      upsertWebhook: observe({}),
    };
    const config: Record<string, unknown> = {
      'serviceAuth.publicKey': publicKey,
      'serviceAuth.issuer': 'medical-api',
      'serviceAuth.audience': 'billing-api',
      'serviceAuth.maxTtlSeconds': 120,
    };

    const moduleRef = await Test.createTestingModule({
      imports: [
        JwtModule.register({}),
        ThrottlerModule.forRoot([{ ttl: 60000, limit: THROTTLE_LIMIT }]),
      ],
      controllers: [InternalConfigController, InternalBillingController],
      providers: [
        { provide: InternalBillingService, useValue: billing },
        { provide: InternalProvisioningService, useValue: provisioning },
        {
          provide: ConfigService,
          useValue: { get: (k: string, d?: unknown) => config[k] ?? d },
        },
        {
          provide: DatabaseService,
          useValue: {
            queryOne: jest.fn().mockResolvedValue({ estado: 'ACTIVO' }),
          },
        },
        { provide: APP_GUARD, useClass: JwtAuthGuard },
        { provide: APP_GUARD, useClass: RolesGuard },
        { provide: APP_GUARD, useClass: AppThrottlerGuard },
        { provide: APP_INTERCEPTOR, useClass: TenantContextInterceptor },
      ],
    }).compile();

    app = moduleRef.createNestApplication({ logger: false });
    app.useGlobalPipes(
      new ValidationPipe({
        transform: true,
        whitelist: true,
        forbidNonWhitelisted: true,
      }),
    );
    app.useGlobalFilters(new AllExceptionsFilter());
    await app.init();
  });

  afterEach(() => app.close());

  const http = () => request(app.getHttpServer());
  const emitir = (tid = TENANT_A, body: object = factura()) =>
    http()
      .post('/internal/v1/facturas')
      .set(as(tid))
      .set('Idempotency-Key', 'clave-de-prueba-1')
      .send(body);

  describe('autenticación', () => {
    const rutas: Array<[string, 'get' | 'post' | 'put', string]> = [
      ['PUT', 'put', '/internal/v1/tenant'],
      ['GET', 'get', '/internal/v1/tenant'],
      ['GET', 'get', '/internal/v1/emisores'],
      ['PUT', 'put', '/internal/v1/emisores/0924383631001'],
      ['POST', 'post', '/internal/v1/emisores/0924383631001/certificado'],
      ['GET', 'get', '/internal/v1/emisores/0924383631001/puntos-emision'],
      ['PUT', 'put', '/internal/v1/emisores/0924383631001/puntos-emision'],
      ['PUT', 'put', '/internal/v1/webhook'],
      ['POST', 'post', '/internal/v1/facturas'],
      ['POST', 'post', '/internal/v1/notas-credito'],
      ['GET', 'get', '/internal/v1/comprobantes'],
      ['GET', 'get', '/internal/v1/referencias/PAGO/1'],
      ['GET', 'get', `/internal/v1/comprobantes/${CLAVE}`],
      ['GET', 'get', `/internal/v1/comprobantes/${CLAVE}/xml`],
      ['GET', 'get', `/internal/v1/comprobantes/${CLAVE}/ride`],
      ['POST', 'post', `/internal/v1/comprobantes/${CLAVE}/reintentar`],
      ['POST', 'post', `/internal/v1/comprobantes/${CLAVE}/anular`],
      ['POST', 'post', '/internal/v1/sincronizar'],
    ];

    it.each(rutas)('%s %s%s exige token', async (_m, method, url) => {
      await http()[method](url).expect(401);
      expect(scopes).toEqual([]);
    });

    it('rechaza el JWT de sesión de un usuario', async () => {
      const session = jwt.sign(
        { sub: 'u', rol: 'SUPERADMIN' },
        { secret: 'secreto-de-sesion', expiresIn: 60 },
      );
      await http()
        .get('/internal/v1/emisores')
        .set('Authorization', `Bearer ${session}`)
        .expect(401);
    });

    it.each([
      ['post', '/internal/v1/facturas'],
      ['put', '/internal/v1/webhook'],
      ['post', `/internal/v1/comprobantes/${CLAVE}/anular`],
    ] as const)(
      'un token de solo lectura no puede %s %s',
      async (method, url) => {
        await http()
          [method](url)
          .set(as(TENANT_A, ['billing:read']))
          .send({})
          .expect(403);
        expect(scopes).toEqual([]);
      },
    );

    it('emitir no autoriza a anular', async () => {
      await http()
        .post(`/internal/v1/comprobantes/${CLAVE}/anular`)
        .set(as(TENANT_A, ['billing:emit']))
        .expect(403);
    });
  });

  describe('contexto de tenant', () => {
    it('el servicio trabaja con el tenant del token', async () => {
      await emitir().expect(201);
      expect(billing.emitirFactura).toHaveBeenCalledWith(
        TENANT_A,
        'clave-de-prueba-1',
        expect.objectContaining({ fechaEmision: '26/11/2026' }),
      );
      expect(scopes).toEqual([TENANT_A]);
    });

    it('una cabecera X-Tenant-ID no cambia el tenant', async () => {
      await http()
        .get('/internal/v1/comprobantes')
        .set(as(TENANT_A))
        .set('X-Tenant-ID', TENANT_B)
        .expect(200);
      expect(scopes).toEqual([TENANT_A]);
    });

    it('peticiones simultáneas de dos clínicas no se mezclan', async () => {
      const seen: Array<[string, string | null]> = [];
      billing.emitirFactura.mockImplementation(async (tid: string) => {
        await new Promise((r) => setTimeout(r, Math.random() * 15));
        seen.push([tid, TenantContext.tenantFilter()]);
        return { situacion: 'creado', resultado: {} };
      });

      await Promise.all(
        Array.from({ length: 20 }, (_, i) =>
          emitir(i % 2 ? TENANT_B : TENANT_A).expect(201),
        ),
      );

      expect(seen).toHaveLength(20);
      for (const [tid, scope] of seen) expect(scope).toBe(tid);
      expect(new Set(seen.map(([t]) => t)).size).toBe(2);
    });

    it('el contexto se conserva tras procesar una subida multipart', async () => {
      await http()
        .post('/internal/v1/emisores/0924383631001/certificado')
        .set(as(TENANT_B))
        .attach('cert', Buffer.alloc(200_000, 1), 'firma.p12')
        .field('password', 'secreta')
        .expect(201);

      expect(scopes).toEqual([TENANT_B]);
      expect(provisioning.subirCertificado).toHaveBeenCalledWith(
        TENANT_B,
        '0924383631001',
        expect.any(Buffer),
        'secreta',
      );
    });
  });

  describe('validación', () => {
    it.each([
      ['tenantId', { tenantId: TENANT_B }],
      ['emisor', { emisor: { ruc: '1790000000001' } }],
      ['secuencial', { secuencial: '000000001' }],
      ['ambiente', { ambiente: '2' }],
    ])('no admite el campo %s en el cuerpo', async (_n, extra) => {
      const res = await emitir(TENANT_A, { ...factura(), ...extra }).expect(
        400,
      );
      expect(JSON.stringify(res.body)).toContain('should not exist');
      expect(billing.emitirFactura).not.toHaveBeenCalled();
    });

    it.each([
      ['sin referencia', { referencia: undefined }],
      ['referencia incompleta', { referencia: { tipo: 'PAGO' } }],
      [
        'referencia con caracteres raros',
        { referencia: { tipo: 'a b', id: '1' } },
      ],
      ['sin comprador', { comprador: undefined }],
      ['sin detalles', { detalles: [] }],
      ['sin pagos', { pagos: [] }],
      ['detalle inválido', { detalles: [{ descripcion: 'x' }] }],
      ['fecha ISO', { fechaEmision: '2026-11-26' }],
      ['RUC corto', { rucEmisor: '123' }],
      ['establecimiento inválido', { establecimiento: '1' }],
    ])('rechaza %s', async (_n, extra) => {
      await emitir(TENANT_A, { ...factura(), ...extra }).expect(400);
      expect(billing.emitirFactura).not.toHaveBeenCalled();
    });

    it.each(['abc', '1'.repeat(48)])(
      'clave de acceso inválida %s → 400',
      async (clave) => {
        await http()
          .get(`/internal/v1/comprobantes/${clave}`)
          .set(as(TENANT_A))
          .expect(400);
        expect(billing.obtener).not.toHaveBeenCalled();
      },
    );

    it('RUC inválido en la ruta → 400', async () => {
      await http()
        .get('/internal/v1/emisores/abc/puntos-emision')
        .set(as(TENANT_A))
        .expect(400);
    });

    it('solo acepta certificados .p12', async () => {
      await http()
        .post('/internal/v1/emisores/0924383631001/certificado')
        .set(as(TENANT_A))
        .attach('cert', Buffer.from('x'), 'firma.exe')
        .field('password', 'x')
        .expect(400);
      expect(provisioning.subirCertificado).not.toHaveBeenCalled();
    });

    it('exige archivo y contraseña', async () => {
      const url = '/internal/v1/emisores/0924383631001/certificado';
      await http()
        .post(url)
        .set(as(TENANT_A))
        .field('password', 'x')
        .expect(400);
      await http()
        .post(url)
        .set(as(TENANT_A))
        .attach('cert', Buffer.from('x'), 'f.p12')
        .expect(400);
    });

    it.each([
      ['sin protocolo', 'clinica.ec/hook'],
      ['otro protocolo', 'file:///etc/passwd'],
    ])('webhook %s → 400', async (_n, url) => {
      await http()
        .put('/internal/v1/webhook')
        .set(as(TENANT_A))
        .send({ url })
        .expect(400);
    });

    it('webhook admite un host de red interna', async () => {
      await http()
        .put('/internal/v1/webhook')
        .set(as(TENANT_A))
        .send({ url: 'http://medical-api:3000/webhooks/facturacion' })
        .expect(200);
    });

    it('webhook rechaza eventos desconocidos', async () => {
      await http()
        .put('/internal/v1/webhook')
        .set(as(TENANT_A))
        .send({ url: 'https://x.ec', eventos: ['todo'] })
        .expect(400);
    });
  });

  describe('respuestas', () => {
    it.each([
      ['creado', 201, undefined],
      ['pendiente', 202, undefined],
      ['repetido', 200, 'true'],
    ])('situación %s → HTTP %i', async (situacion, status, replay) => {
      billing.emitirFactura.mockResolvedValue({
        situacion,
        resultado: { estado: 'X' },
      });
      const res = await emitir().expect(status);
      expect(res.body).toEqual({ estado: 'X' });
      expect(res.headers['idempotent-replay']).toBe(replay);
    });

    it('entrega XML y RIDE con su tipo de contenido', async () => {
      const xml = await http()
        .get(`/internal/v1/comprobantes/${CLAVE}/xml`)
        .set(as(TENANT_A))
        .expect(200);
      expect(xml.headers['content-type']).toContain('application/xml');

      const pdf = await http()
        .get(`/internal/v1/comprobantes/${CLAVE}/ride`)
        .set(as(TENANT_A))
        .expect(200);
      expect(pdf.headers['content-type']).toContain('application/pdf');
      expect(scopes).toEqual([TENANT_A, TENANT_A]);
    });
  });

  describe('límite por clínica', () => {
    it('agotar el cupo de una clínica no afecta a otra', async () => {
      const headersA = as(TENANT_A);
      const statuses: number[] = [];
      for (let i = 0; i < THROTTLE_LIMIT + 2; i++) {
        const res = await http().get('/internal/v1/emisores').set(headersA);
        statuses.push(res.status);
      }

      expect(statuses.filter((s) => s === 200)).toHaveLength(THROTTLE_LIMIT);
      expect(statuses.at(-1)).toBe(429);
      await http().get('/internal/v1/emisores').set(as(TENANT_B)).expect(200);
    });
  });
});
