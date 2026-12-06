import {
  BadRequestException,
  ConflictException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { DatabaseService } from '../../src/database/database.service';
import { TenantContext } from '../../src/common/tenant/tenant-context';
import { IdempotencyService } from '../../src/common/idempotency/idempotency.service';
import { SriRepositoryService } from '../../src/modules/sri/services/sri-repository.service';
import { SriService } from '../../src/modules/sri/sri.service';
import { EmisoresService } from '../../src/modules/emisores/emisores.service';
import { EmisorAmbiente } from '../../src/modules/emisores/dto';
import { PuntosEmisionService } from '../../src/modules/puntos-emision/puntos-emision.service';
import { WebhooksService } from '../../src/modules/webhooks/webhooks.service';
import {
  ADMIN_URL,
  connectService,
  createAppRole,
  createDatabase,
  dropDatabase,
  runSql,
  TestDatabase,
  withClient,
} from './db';

const suite = ADMIN_URL ? describe : describe.skip;

suite.each([
  ['solo filtros de la aplicación', false],
  ['con Row Level Security', true],
])('Aislamiento entre clínicas — %s', (_titulo, rls) => {
  let testDb: TestDatabase;
  let db: DatabaseService;
  let repo: SriRepositoryService;
  let emisores: EmisoresService;
  let puntos: PuntosEmisionService;
  let idempotency: IdempotencyService;

  interface Clinica {
    tenantId: string;
    ruc: string;
    emisorId: string;
    puntoId: string;
    comprobanteId: string;
    clave: string;
  }
  let A: Clinica;
  let B: Clinica;

  const como = <T>(c: { tenantId: string }, fn: () => Promise<T>) =>
    TenantContext.run({ kind: 'tenant', tenantId: c.tenantId }, fn);
  const sistema = <T>(fn: () => Promise<T>) => TenantContext.runAsSystem(fn);
  const clave = (n: number) => String(n).padStart(49, '0');

  async function clinica(ruc: string, n: number): Promise<Clinica> {
    const tenantId = randomUUID();
    await db.query('INSERT INTO tenants (id, nombre) VALUES ($1, $2)', [
      tenantId,
      `Clínica ${n}`,
    ]);
    return como({ tenantId }, async () => {
      const emisor = await emisores.create({
        ruc,
        razonSocial: `Clínica ${n}`,
        direccionMatriz: 'Quito',
        ambiente: EmisorAmbiente.PRUEBAS,
        tenantId,
      });
      const punto = await puntos.create(emisor.id, {
        establecimiento: '001',
        puntoEmision: '001',
        direccionEstablecimiento: 'Quito',
      });
      const comprobante = await repo.createComprobante({
        emisor_id: emisor.id,
        punto_emision_id: punto.id,
        tipo_comprobante: '01',
        ambiente: '1',
        tipo_emision: '1',
        secuencial: '000000900',
        clave_acceso: clave(n),
        fecha_emision: '2026-11-26',
        estado: 'AUTORIZADO',
        tipo_sistema_externo: 'PAGO',
        id_referencia_externa: 'pago-comun',
      });
      await repo.createDetalles([
        {
          comprobante_id: comprobante.id!,
          descripcion: `Detalle ${n}`,
          cantidad: 1,
          precio_unitario: 1,
        },
      ]);
      return {
        tenantId,
        ruc,
        emisorId: emisor.id,
        puntoId: punto.id,
        comprobanteId: comprobante.id!,
        clave: clave(n),
      };
    });
  }

  beforeAll(async () => {
    testDb = await createDatabase('mt_iso');
    await runSql(testDb, 'migrations/001_multitenant.sql');
    if (rls) {
      await runSql(testDb, 'migrations/002_rls.sql');
      await createAppRole(testDb);
    }
    db = await connectService(testDb, { rls });
    const noCache = { get: async () => undefined, set: async () => undefined };
    repo = new SriRepositoryService(
      db,
      { get: (_k: string, d: unknown) => d } as any,
      noCache as any,
    );
    emisores = new EmisoresService(db, {} as any);
    puntos = new PuntosEmisionService(db);
    idempotency = new IdempotencyService(db);
    A = await clinica('0924383631001', 1);
    B = await clinica('1790016919001', 2);
  });

  afterAll(async () => {
    await db?.onModuleDestroy();
    await dropDatabase(testDb);
  });

  describe('lectura', () => {
    it('cada clínica solo encuentra su emisor', async () => {
      await como(A, async () => {
        await expect(repo.findEmisorByRuc(A.ruc)).resolves.toMatchObject({
          id: A.emisorId,
          tenant_id: A.tenantId,
        });
        await expect(repo.findEmisorByRuc(B.ruc)).resolves.toBeNull();
      });
    });

    it('un comprobante ajeno no existe', async () => {
      await como(A, async () => {
        await expect(
          repo.findComprobanteByClaveAcceso(B.clave),
        ).resolves.toBeNull();
        await expect(
          repo.findComprobanteConDetalles(B.clave),
        ).resolves.toBeNull();
        await expect(
          repo.findComprobanteConDetalles(A.clave),
        ).resolves.toBeTruthy();
      });
    });

    it('el listado solo contiene lo propio, aunque se pida lo ajeno', async () => {
      await como(A, async () => {
        const todo = await repo.findComprobantes({ limit: 50 });
        expect(todo.total).toBe(1);
        expect(todo.data.map((c) => c.clave_acceso)).toEqual([A.clave]);

        for (const filtro of [
          { rucEmisor: B.ruc },
          { emisorIds: [B.emisorId] },
        ]) {
          const ajeno = await repo.findComprobantes({ limit: 50, ...filtro });
          expect(ajeno.data).toEqual([]);
        }
      });
    });

    it('la misma referencia externa en dos clínicas no se cruza', async () => {
      const filas = await como(A, () =>
        repo.findComprobantesPorReferencia('PAGO', 'pago-comun'),
      );
      expect(filas.map((f) => f.clave_acceso)).toEqual([A.clave]);
    });

    it('SUPERADMIN ve ambas', async () => {
      const { total } = await sistema(() =>
        repo.findComprobantes({ limit: 50 }),
      );
      expect(total).toBe(2);
    });

    it('el punto de emisión ajeno no se resuelve', async () => {
      await expect(
        como(A, () => repo.findPuntoEmision(B.emisorId, '001', '001')),
      ).resolves.toBeNull();
    });
  });

  describe('escritura', () => {
    const estadoDe = (c: Clinica) =>
      sistema(() => repo.findComprobanteByClaveAcceso(c.clave)).then(
        (r) => r!.estado,
      );

    it('no se puede modificar un comprobante ajeno', async () => {
      await como(A, async () => {
        await repo.updateComprobante(B.comprobanteId, { estado: 'ANULADO' });
        await repo.updateComprobanteByClaveAcceso(B.clave, {
          estado: 'ANULADO',
        });
      });
      await expect(estadoDe(B)).resolves.toBe('AUTORIZADO');
    });

    it('no se puede registrar el RUC de otra clínica', async () => {
      await expect(
        como(A, () =>
          emisores.create({
            ruc: B.ruc,
            razonSocial: 'Intruso',
            direccionMatriz: 'Q',
            ambiente: EmisorAmbiente.PRUEBAS,
            tenantId: A.tenantId,
          }),
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it('25 reservas de secuencial simultáneas dan 25 números distintos', async () => {
      const numeros = await como(A, () =>
        Promise.all(
          Array.from({ length: 25 }, () =>
            repo.executeInTransaction((client) =>
              repo.getNextSecuencial(A.puntoId, '01', client),
            ),
          ),
        ),
      );
      expect(new Set(numeros).size).toBe(25);
      expect(numeros.map(Number).sort((x, y) => x - y)).toEqual(
        Array.from({ length: 25 }, (_, i) => i + 1),
      );
    });

    it('las numeraciones de cada clínica son independientes', async () => {
      await expect(
        como(B, () => repo.getNextSecuencial(B.puntoId, '01')),
      ).resolves.toBe('000000001');
    });

    it('un secuencial manual adelanta el contador pero no lo retrocede', async () => {
      await como(B, async () => {
        await repo.registrarSecuencialManual(B.puntoId, '04', '000000050');
        await repo.registrarSecuencialManual(B.puntoId, '04', '000000010');
        await expect(repo.getNextSecuencial(B.puntoId, '04')).resolves.toBe(
          '000000051',
        );
      });
    });

    it('el contador no puede retroceder por debajo de un comprobante vigente', async () => {
      await como(A, async () => {
        const cambiar = (ultimoSecuencial: number) =>
          puntos.updateSecuencial(A.emisorId, A.puntoId, '01', {
            ultimoSecuencial,
          });
        // Hay un comprobante vigente número 900
        await expect(cambiar(899)).rejects.toThrow('comprobantes vigentes');
        await expect(cambiar(900)).resolves.toMatchObject({
          ultimoSecuencial: 900,
        });
        // Otro tipo de comprobante no se ve afectado
        await expect(
          puntos.updateSecuencial(A.emisorId, A.puntoId, '05', {
            ultimoSecuencial: 0,
          }),
        ).resolves.toMatchObject({ ultimoSecuencial: 0 });
      });
    });

    it('detecta un número vigente solo dentro de la propia clínica', async () => {
      const filtro = (c: Clinica) => ({
        puntoEmisionId: c.puntoId,
        tipoComprobante: '01',
        ambiente: '1',
        secuencial: '000000900',
      });
      await expect(
        como(A, () => repo.existeSecuencialVigente(filtro(A))),
      ).resolves.toBe(true);
      await expect(
        como(A, () => repo.existeSecuencialVigente(filtro(B))),
      ).resolves.toBe(false);
      await expect(
        como(A, () =>
          repo.existeSecuencialVigente({
            ...filtro(A),
            excluirId: A.comprobanteId,
          }),
        ),
      ).resolves.toBe(false);
    });
  });

  describe('idempotencia', () => {
    const solicitud = (c: Clinica, key: string, extra = {}) => ({
      tenantId: c.tenantId,
      clave: key,
      operacion: '01',
      payload: { total: 1 },
      ...extra,
    });
    const reservar = (c: Clinica, key: string, extra = {}) =>
      como(c, () => idempotency.reservar(solicitud(c, key, extra)));

    it('de 15 peticiones simultáneas solo una puede emitir', async () => {
      const r = await Promise.allSettled(
        Array.from({ length: 15 }, () => reservar(A, 'concurrente-1')),
      );
      expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
      for (const x of r) {
        if (x.status === 'rejected') {
          expect(x.reason).toBeInstanceOf(ConflictException);
        }
      }
    });

    it('claves distintas para el mismo origen: solo una gana', async () => {
      const r = await Promise.allSettled(
        Array.from({ length: 10 }, (_, i) =>
          reservar(A, `origen-${i}`, { referencia: '01:PAGO:x' }),
        ),
      );
      expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    });

    it('la misma clave en dos clínicas es independiente', async () => {
      await expect(reservar(A, 'clave-comun')).resolves.toEqual({
        tipo: 'nueva',
      });
      await expect(reservar(B, 'clave-comun')).resolves.toEqual({
        tipo: 'nueva',
      });
    });

    it('rechaza otro cuerpo con la misma clave', async () => {
      await reservar(A, 'cuerpo-1');
      await expect(
        reservar(A, 'cuerpo-1', { payload: { total: 2 } }),
      ).rejects.toThrow(UnprocessableEntityException);
    });

    it('fallar antes de enviar libera la clave', async () => {
      await reservar(A, 'libera-1');
      await como(A, () => idempotency.fallar(A.tenantId, 'libera-1'));
      await expect(reservar(A, 'libera-1')).resolves.toEqual({
        tipo: 'nueva',
      });
    });

    it('fallar después de enviar la deja INCIERTO', async () => {
      await reservar(A, 'incierto-1');
      await como(A, async () => {
        await idempotency.marcarEnvio(A.tenantId, 'incierto-1', clave(77));
        await idempotency.fallar(A.tenantId, 'incierto-1');
      });
      await expect(reservar(A, 'incierto-1')).resolves.toMatchObject({
        tipo: 'repetida',
        estado: 'INCIERTO',
        claveAcceso: clave(77),
      });
    });

    it('completar permite repetir la respuesta; el encolado no la pisa', async () => {
      await reservar(A, 'completa-1');
      await como(A, async () => {
        await idempotency.completar(A.tenantId, 'completa-1', {
          estado: 'AUTORIZADO',
        });
        await idempotency.completar(
          A.tenantId,
          'completa-1',
          { estado: 'EN_COLA' },
          { soloSiEnProceso: true },
        );
      });
      await expect(reservar(A, 'completa-1')).resolves.toMatchObject({
        estado: 'COMPLETADO',
        respuesta: { estado: 'AUTORIZADO' },
      });
    });

    it('un comprobante rechazado libera su origen', async () => {
      const referencia = '01:PAGO:rechazado';
      await reservar(A, 'rech-1', { referencia });
      await como(A, async () => {
        await idempotency.marcarEnvio(A.tenantId, 'rech-1', A.clave);
        await idempotency.completar(A.tenantId, 'rech-1', {});
      });
      await expect(reservar(A, 'rech-2', { referencia })).rejects.toThrow(
        ConflictException,
      );

      await sistema(() =>
        repo.updateComprobante(A.comprobanteId, { estado: 'DEVUELTA' }),
      );
      await expect(reservar(A, 'rech-3', { referencia })).resolves.toEqual({
        tipo: 'nueva',
      });
      await sistema(() =>
        repo.updateComprobante(A.comprobanteId, { estado: 'AUTORIZADO' }),
      );
    });

    it('retoma una reserva abandonada, una sola vez', async () => {
      await reservar(A, 'abandono-1');
      await withClient(testDb, (c) =>
        c.query(
          `UPDATE idempotencia SET updated_at = now() - interval '1 hour' WHERE clave = 'abandono-1'`,
        ),
      );
      const r = await Promise.allSettled([
        reservar(A, 'abandono-1'),
        reservar(A, 'abandono-1'),
        reservar(A, 'abandono-1'),
      ]);
      expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    });
  });

  describe('webhooks y anulaciones', () => {
    it('un evento solo llega a su clínica y a la plataforma', async () => {
      await sistema(async () => {
        const insert = (
          nombre: string,
          tenant: string | null,
          emisor?: string,
        ) =>
          db.query(
            `INSERT INTO webhook_configs (nombre, url, eventos, secreto, tenant_id, emisor_id)
             VALUES ($1, $2, ARRAY['comprobante.autorizado'], 's', $3, $4)`,
            [nombre, nombre, tenant, emisor ?? null],
          );
        await insert('a-emisor', A.tenantId, A.emisorId);
        await insert('a-todo', A.tenantId);
        await insert('b-todo', B.tenantId);
        await insert('plataforma', null);
      });
      const queue = { add: jest.fn() };
      const webhooks = new WebhooksService(db, queue as any);
      const destinos = async (payload: Record<string, unknown>) => {
        queue.add.mockClear();
        await webhooks.emit(
          'comprobante.autorizado',
          payload,
          payload.emisorId as string | undefined,
        );
        return queue.add.mock.calls.map((c) => c[1].url).sort();
      };

      await expect(
        destinos({ tenantId: A.tenantId, emisorId: A.emisorId }),
      ).resolves.toEqual(['a-emisor', 'a-todo', 'plataforma']);
      await expect(
        destinos({ tenantId: B.tenantId, emisorId: B.emisorId }),
      ).resolves.toEqual(['b-todo', 'plataforma']);
      await expect(destinos({})).resolves.toEqual(['plataforma']);
    });

    it('una solicitud de anulación ajena no es visible', async () => {
      const id = await sistema(async () => {
        const r = await db.query(
          `INSERT INTO anulacion_solicitudes (comprobante_clave_acceso, tipo_comprobante, emisor_ruc, receptor_identificacion)
           VALUES ($1, '04', $2, 'x') RETURNING id`,
          [B.clave, B.ruc],
        );
        return r.rows[0].id as string;
      });
      const sri = new SriService(
        {} as any,
        repo,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        { emit: jest.fn() } as any,
        {} as any,
        {} as any,
        db,
        {} as any,
      );

      await expect(
        como(A, () => sri.consultarSolicitudAnulacion(id)),
      ).rejects.toThrow('no encontrada');
      await expect(
        como(A, () => sri.responderSolicitudAnulacion(id, 'ACEPTADA')),
      ).rejects.toThrow('no encontrada');
      await expect(
        como(B, () => sri.consultarSolicitudAnulacion(id)),
      ).resolves.toMatchObject({ comprobanteClaveAcceso: B.clave });
    });
  });

  (rls ? describe : describe.skip)(
    'RLS: consultas SIN filtro de tenant',
    () => {
      const todas = (tabla: string) =>
        db.query(`SELECT * FROM ${tabla}`).then((r) => r.rows);

      it('el superusuario no sirve como usuario de la aplicación', async () => {
        await expect(
          connectService(testDb, { rls: true, asAdmin: true }),
        ).rejects.toThrow('ignoraría las políticas');
      });

      it.each([
        'emisores',
        'establecimientos',
        'puntos_emision',
        'secuenciales',
        'comprobantes',
        'comprobante_detalles',
        'webhook_configs',
        'idempotencia',
        'anulacion_solicitudes',
      ])('%s: sin contexto no se ve nada', async (tabla) => {
        await expect(todas(tabla)).resolves.toEqual([]);
        await expect(
          sistema(() => todas(tabla)).then((r) => r.length),
        ).resolves.toBeGreaterThan(0);
      });

      it('cada tenant ve solo sus filas, incluidas las hijas', async () => {
        await como(A, async () => {
          expect((await todas('comprobantes')).map((c) => c.id)).toEqual([
            A.comprobanteId,
          ]);
          expect(
            (await todas('comprobante_detalles')).map((d) => d.descripcion),
          ).toEqual(['Detalle 1']);
          expect((await todas('emisores')).map((e) => e.id)).toEqual([
            A.emisorId,
          ]);
          expect(
            new Set(
              (await todas('secuenciales')).map((s) => s.punto_emision_id),
            ),
          ).toEqual(new Set([A.puntoId]));
        });
      });

      it('no puede insertar a nombre de otro tenant', async () => {
        await expect(
          como(A, () =>
            db.query(
              `INSERT INTO emisores (tenant_id, ruc, razon_social, direccion_matriz)
               VALUES ($1, '9999999999001', 'X', 'Q')`,
              [B.tenantId],
            ),
          ),
        ).rejects.toThrow('row-level security');
      });

      it('no puede colgar filas hijas de un padre ajeno', async () => {
        await expect(
          como(A, () =>
            db.query(
              `INSERT INTO comprobante_detalles (comprobante_id, descripcion, cantidad, precio_unitario)
               VALUES ($1, 'intruso', 1, 1)`,
              [B.comprobanteId],
            ),
          ),
        ).rejects.toThrow('row-level security');
      });

      it.each([
        ['comprobantes', 'UPDATE comprobantes SET estado = estado'],
        ['comprobante_detalles', 'DELETE FROM comprobante_detalles'],
        [
          'secuenciales',
          'UPDATE secuenciales SET ultimo_secuencial = ultimo_secuencial',
        ],
      ])(
        'una sentencia masiva sobre %s solo alcanza filas propias',
        async (tabla, sql) => {
          const contar = () =>
            db
              .query(`SELECT count(*)::int AS n FROM ${tabla}`)
              .then((r) => r.rows[0].n as number);
          const propias = await como(A, contar);
          const total = await sistema(contar);

          let afectadas: number | null = null;
          await expect(
            como(A, () =>
              db.transaction(async (c) => {
                afectadas = (await c.query(sql)).rowCount;
                // Se deshace para no alterar las demás pruebas
                throw new Error('deshacer');
              }),
            ),
          ).rejects.toThrow('deshacer');

          expect(afectadas).toBe(propias);
          expect(propias).toBeLessThan(total);
        },
      );

      it('el tenant no queda pegado a la conexión reutilizada', async () => {
        for (let i = 0; i < 30; i++) {
          await como(i % 2 ? A : B, () => db.query('SELECT 1'));
        }
        await expect(todas('comprobantes')).resolves.toEqual([]);
      });
    },
  );
});
