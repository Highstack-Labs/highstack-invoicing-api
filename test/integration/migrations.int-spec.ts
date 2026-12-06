import { randomUUID } from 'node:crypto';
import {
  ADMIN_URL,
  createDatabase,
  dropDatabase,
  runSql,
  TestDatabase,
  withClient,
} from './db';

const suite = ADMIN_URL ? describe : describe.skip;

/** Inserta un tenant con emisor, establecimiento y punto usando SQL directo. */
async function seed(db: TestDatabase, ruc: string, tenantId = randomUUID()) {
  return withClient(db, async (c) => {
    await c.query(
      `INSERT INTO tenants (id, nombre) VALUES ($1, 'T') ON CONFLICT DO NOTHING`,
      [tenantId],
    );
    const emisor = await c.query(
      `INSERT INTO emisores (tenant_id, ruc, razon_social, direccion_matriz)
       VALUES ($1, $2, 'R', 'Q') RETURNING id`,
      [tenantId, ruc],
    );
    const est = await c.query(
      `INSERT INTO establecimientos (emisor_id, codigo, direccion)
       VALUES ($1, '001', 'Q') RETURNING id`,
      [emisor.rows[0].id],
    );
    const punto = await c.query(
      `INSERT INTO puntos_emision (establecimiento_id, codigo)
       VALUES ($1, '001') RETURNING id`,
      [est.rows[0].id],
    );
    return {
      tenantId,
      emisorId: emisor.rows[0].id as string,
      puntoId: punto.rows[0].id as string,
    };
  });
}

type Seed = Awaited<ReturnType<typeof seed>>;

function insertComprobante(
  db: TestDatabase,
  s: Seed,
  extra: Record<string, unknown> = {},
) {
  const row = {
    emisor_id: s.emisorId,
    punto_emision_id: s.puntoId,
    tipo_comprobante: '01',
    ambiente: '1',
    secuencial: '000000001',
    clave_acceso: randomUUID().replace(/-/g, ''),
    fecha_emision: '2026-11-26',
    estado: 'AUTORIZADO',
    ...extra,
  };
  const keys = Object.keys(row);
  return withClient(db, (c) =>
    c.query(
      `INSERT INTO comprobantes (${keys.join(',')})
       VALUES (${keys.map((_, i) => `$${i + 1}`).join(',')}) RETURNING *`,
      Object.values(row),
    ),
  ).then((r) => r.rows[0]);
}

const codeOf = (promise: Promise<unknown>) =>
  promise.then(
    () => 'sin error',
    (e: { code?: string; message: string }) => e.code ?? e.message,
  );

suite('Migraciones (PostgreSQL real)', () => {
  const bases: TestDatabase[] = [];
  const nueva = async () => {
    const db = await createDatabase('mt_mig');
    bases.push(db);
    return db;
  };
  afterAll(async () => {
    for (const db of bases) await dropDatabase(db);
  });

  describe('verificaciones previas', () => {
    const columnaCreada = (db: TestDatabase) =>
      withClient(db, (c) =>
        c.query(
          `SELECT 1 FROM information_schema.columns
           WHERE table_name = 'comprobantes' AND column_name = 'tenant_id'`,
        ),
      ).then((r) => r.rowCount! > 0);

    it('se detiene ante un emisor sin tenant, sin cambiar nada', async () => {
      const db = await nueva();
      await withClient(db, (c) =>
        c.query(
          `INSERT INTO emisores (ruc, razon_social, direccion_matriz)
           VALUES ('0924383631001', 'Huérfano', 'Q')`,
        ),
      );

      await expect(
        runSql(db, 'migrations/001_multitenant.sql'),
      ).rejects.toThrow('emisores sin tenant');
      await expect(columnaCreada(db)).resolves.toBe(false);
    });

    it('se detiene ante un RUC repetido entre tenants', async () => {
      const db = await nueva();
      await seed(db, '0924383631001');
      await seed(db, '0924383631001');

      await expect(
        runSql(db, 'migrations/001_multitenant.sql'),
      ).rejects.toThrow('RUC registrados más de una vez: 0924383631001');
      await expect(columnaCreada(db)).resolves.toBe(false);
    });

    it('el preflight se ejecuta sin errores', async () => {
      const db = await nueva();
      await expect(
        runSql(db, 'migrations/000_preflight.sql'),
      ).resolves.toBeDefined();
    });
  });

  describe('sobre datos existentes', () => {
    let db: TestDatabase;
    let a: Seed;
    let comprobanteId: string;
    const estadoWebhooks = () =>
      withClient(db, (c) =>
        c.query(
          'SELECT nombre, activo, tenant_id FROM webhook_configs ORDER BY nombre',
        ),
      ).then((r) => r.rows);

    beforeAll(async () => {
      db = await nueva();
      a = await seed(db, '0924383631001');
      comprobanteId = (await insertComprobante(db, a)).id;
      await withClient(db, (c) =>
        c.query(
          `INSERT INTO webhook_configs (nombre, url, secreto, emisor_id)
             VALUES ('a-emisor', 'u', 's', '${a.emisorId}');
           INSERT INTO webhook_configs (nombre, url, secreto)
             VALUES ('b-global', 'u', 's');`,
        ),
      );
      await runSql(db, 'migrations/001_multitenant.sql');
    });

    it('asigna a cada comprobante el tenant de su emisor', async () => {
      const r = await withClient(db, (c) =>
        c.query('SELECT tenant_id FROM comprobantes WHERE id = $1', [
          comprobanteId,
        ]),
      );
      expect(r.rows[0].tenant_id).toBe(a.tenantId);
    });

    it('completa el tenant de los webhooks y desactiva los globales', async () => {
      await expect(estadoWebhooks()).resolves.toEqual([
        { nombre: 'a-emisor', activo: true, tenant_id: a.tenantId },
        { nombre: 'b-global', activo: false, tenant_id: null },
      ]);
    });

    it('puede ejecutarse otra vez sin deshacer decisiones posteriores', async () => {
      await withClient(db, (c) =>
        c.query('UPDATE webhook_configs SET activo = true'),
      );
      await runSql(db, 'migrations/001_multitenant.sql');
      const hooks = await estadoWebhooks();
      expect(hooks.every((h) => h.activo)).toBe(true);
    });

    it('RLS se aplica, se revierte y vuelve a aplicarse', async () => {
      const politicas = () =>
        withClient(db, (c) =>
          c.query(
            `SELECT count(*)::int AS n FROM pg_policies WHERE policyname = 'tenant_isolation'`,
          ),
        ).then((r) => r.rows[0].n as number);

      await runSql(db, 'migrations/002_rls.sql');
      await runSql(db, 'migrations/002_rls.sql');
      expect(await politicas()).toBe(20);
      await runSql(db, 'migrations/003_rls_rollback.sql');
      expect(await politicas()).toBe(0);
      await runSql(db, 'migrations/002_rls.sql');
      expect(await politicas()).toBe(20);
    });

    it('toda tabla con datos de un tenant queda protegida', async () => {
      const sinProteger = await withClient(db, (c) =>
        c.query(
          `SELECT c.relname FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = 'public' AND c.relkind = 'r' AND NOT c.relrowsecurity
           ORDER BY 1`,
        ),
      ).then((r) => r.rows.map((x) => x.relname));

      // Solo catálogos globales y tablas de plataforma/autenticación
      expect(sinProteger).toEqual([
        'auditoria',
        'catalogo_documentos_sustento',
        'catalogo_formas_pago',
        'catalogo_impuestos',
        'catalogo_motivos_traslado',
        'catalogo_retenciones',
        'catalogo_tarifas_impuesto',
        'catalogo_tipos_identificacion',
        'sistema_config',
        'tenants',
        'usuarios',
      ]);
    });
  });

  describe('restricciones', () => {
    let db: TestDatabase;
    let a: Seed;
    let b: Seed;

    beforeAll(async () => {
      db = await nueva();
      await runSql(db, 'migrations/001_multitenant.sql');
      a = await seed(db, '0924383631001');
      b = await seed(db, '1790016919001');
    });

    it('un emisor sin tenant es imposible', async () => {
      await expect(
        codeOf(
          withClient(db, (c) =>
            c.query(
              `INSERT INTO emisores (ruc, razon_social, direccion_matriz) VALUES ('1111111111001','R','Q')`,
            ),
          ),
        ),
      ).resolves.toBe('23502');
    });

    it('el RUC es único en toda la plataforma', async () => {
      await expect(codeOf(seed(db, '0924383631001'))).resolves.toBe('23505');
    });

    it('el tenant del comprobante se deriva del emisor', async () => {
      const row = await insertComprobante(db, a, { secuencial: '000000010' });
      expect(row.tenant_id).toBe(a.tenantId);
    });

    it('no admite un tenant distinto al del emisor', async () => {
      await expect(
        codeOf(
          insertComprobante(db, a, {
            tenant_id: b.tenantId,
            secuencial: '000000011',
          }),
        ),
      ).resolves.toBe('23514');
    });

    it('no admite el punto de emisión de otro emisor', async () => {
      await expect(
        codeOf(
          insertComprobante(db, a, {
            punto_emision_id: b.puntoId,
            secuencial: '000000012',
          }),
        ),
      ).resolves.toBe('23514');
    });

    it('un comprobante no se puede trasladar a otro tenant', async () => {
      const row = await insertComprobante(db, a, { secuencial: '000000013' });
      await expect(
        codeOf(
          withClient(db, (c) =>
            c.query('UPDATE comprobantes SET tenant_id = $1 WHERE id = $2', [
              b.tenantId,
              row.id,
            ]),
          ),
        ),
      ).resolves.toBe('23514');
    });

    describe('numeración', () => {
      const numero = { secuencial: '000000100' };

      it('no permite dos comprobantes vigentes con el mismo número', async () => {
        await insertComprobante(db, a, numero);
        for (const estado of ['AUTORIZADO', 'PENDIENTE', 'EN PROCESO']) {
          await expect(
            codeOf(insertComprobante(db, a, { ...numero, estado })),
          ).resolves.toBe('23505');
        }
      });

      it('permite el mismo número en otro ambiente, tipo o emisor', async () => {
        await insertComprobante(db, a, { ...numero, ambiente: '2' });
        await insertComprobante(db, a, { ...numero, tipo_comprobante: '04' });
        await insertComprobante(db, b, numero);
      });

      it.each(['DEVUELTA', 'RECHAZADO', 'NO AUTORIZADO', 'ANULADO'])(
        'un comprobante %s libera el número',
        async (estado) => {
          const secuencial = `0000002${estado.length}`.padEnd(9, '0');
          await insertComprobante(db, a, { secuencial, estado });
          await insertComprobante(db, a, { secuencial });
        },
      );
    });

    it.each([
      ['emisor de otro tenant', () => [a.emisorId, b.tenantId], '23503'],
      ['emisor sin tenant', () => [a.emisorId, null], '23514'],
    ])('rechaza un webhook con %s', async (_n, values, code) => {
      await expect(
        codeOf(
          withClient(db, (c) =>
            c.query(
              `INSERT INTO webhook_configs (nombre, url, secreto, emisor_id, tenant_id)
               VALUES ('x','u','s',$1,$2)`,
              values(),
            ),
          ),
        ),
      ).resolves.toBe(code);
    });
  });
});
