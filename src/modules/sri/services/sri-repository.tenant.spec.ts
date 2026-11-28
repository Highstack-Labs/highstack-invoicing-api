import { ForbiddenException } from '@nestjs/common';
import { SriRepositoryService } from './sri-repository.service';
import { TenantContext } from '../../../common/tenant/tenant-context';

/** Toda consulta de acceso a datos debe quedar acotada al tenant en curso. */
describe('SriRepositoryService — aislamiento por tenant', () => {
  let db: { query: jest.Mock; queryOne: jest.Mock };
  let cache: { get: jest.Mock; set: jest.Mock };
  let repo: SriRepositoryService;

  beforeEach(() => {
    db = {
      query: jest.fn().mockResolvedValue({
        rows: [{ ultimo_secuencial: 7, count: '0' }],
      }),
      queryOne: jest.fn().mockResolvedValue(null),
    };
    cache = { get: jest.fn(), set: jest.fn() };
    repo = new SriRepositoryService(
      db as any,
      { get: (_k: string, d: unknown) => d } as any,
      cache as any,
    );
  });

  const asTenant = <T>(id: string, fn: () => Promise<T>) =>
    TenantContext.run({ kind: 'tenant', tenantId: id }, fn);

  const lastCall = () => {
    const calls = [...db.query.mock.calls, ...db.queryOne.mock.calls];
    return calls.at(-1) as [string, unknown[]];
  };

  const operaciones: Array<[string, () => Promise<unknown>]> = [
    ['findEmisorByRuc', () => repo.findEmisorByRuc('0924383631001')],
    ['findPuntoEmision', () => repo.findPuntoEmision('e-1', '001', '001')],
    [
      'findComprobanteByClaveAcceso',
      () => repo.findComprobanteByClaveAcceso('c'),
    ],
    ['findComprobanteConDetalles', () => repo.findComprobanteConDetalles('c')],
    ['updateComprobante', () => repo.updateComprobante('id', { estado: 'X' })],
    [
      'updateComprobanteByClaveAcceso',
      () => repo.updateComprobanteByClaveAcceso('c', { estado: 'X' }),
    ],
    ['findComprobantes', () => repo.findComprobantes({ limit: 10 })],
    [
      'existeSecuencialVigente',
      () =>
        repo.existeSecuencialVigente({
          puntoEmisionId: 'p',
          tipoComprobante: '01',
          ambiente: '1',
          secuencial: '000000001',
        }),
    ],
    [
      'findComprobantesPorReferencia',
      () => repo.findComprobantesPorReferencia('PAGO', '1'),
    ],
  ];

  describe.each(operaciones)('%s', (_name, run) => {
    it('filtra por el tenant del contexto', async () => {
      await asTenant('tenant-A', run);

      const todas = [...db.query.mock.calls, ...db.queryOne.mock.calls];
      expect(todas.length).toBeGreaterThan(0);
      for (const [sql, values] of todas) {
        expect(sql).toContain('tenant_id');
        expect(values).toContain('tenant-A');
      }
    });

    it('sin contexto no consulta nada (falla cerrado)', async () => {
      await expect(run()).rejects.toThrow(ForbiddenException);
      expect(db.query).not.toHaveBeenCalled();
      expect(db.queryOne).not.toHaveBeenCalled();
    });
  });

  describe('findEmisorByRuc', () => {
    it('no lee el binario del certificado ni la contraseña en claro', async () => {
      await asTenant('t', () => repo.findEmisorByRuc('0924383631001'));
      const [sql] = lastCall();
      expect(sql).not.toContain('*');
      expect(sql).not.toContain('certificado_p12');
      expect(sql).not.toMatch(/certificado_password[,\s]/);
    });

    it('nunca usa caché (evita secretos en Redis y datos obsoletos)', async () => {
      await asTenant('t', () => repo.findEmisorByRuc('0924383631001'));
      await asTenant('t', () => repo.findEmisorByRuc('0924383631001'));
      expect(db.queryOne).toHaveBeenCalledTimes(2);
      expect(cache.get).not.toHaveBeenCalled();
      expect(cache.set).not.toHaveBeenCalled();
    });

    it('en alcance de sistema no restringe', async () => {
      await TenantContext.runAsSystem(() =>
        repo.findEmisorByRuc('0924383631001'),
      );
      expect(lastCall()[1]).toEqual(['0924383631001', 'ACTIVO', null]);
    });
  });

  describe('caché de puntos de emisión', () => {
    it('la clave de caché incluye el alcance', async () => {
      db.queryOne.mockResolvedValue({ punto_emision_id: 'p' });
      await asTenant('A', () => repo.findPuntoEmision('e', '001', '001'));
      await asTenant('B', () => repo.findPuntoEmision('e', '001', '001'));

      const keys = cache.get.mock.calls.map((c) => c[0]);
      expect(keys[0]).toContain(':A:');
      expect(keys[1]).toContain(':B:');
    });
  });

  describe('findComprobantes', () => {
    it('el filtro de tenant va primero y también en el conteo', async () => {
      await asTenant('A', () => repo.findComprobantes({ limit: 5 }));
      for (const [sql, values] of db.query.mock.calls) {
        expect(sql).toContain('c.tenant_id = $1');
        expect(values[0]).toBe('A');
      }
    });

    it('indicar emisores o RUC ajenos no quita el filtro de tenant', async () => {
      await asTenant('A', () =>
        repo.findComprobantes({
          limit: 5,
          emisorIds: ['emisor-de-B'],
          rucEmisor: '1790000000001',
        }),
      );
      const [sql, values] = db.query.mock.calls.at(-1)!;
      expect(sql).toContain('c.tenant_id = $1');
      expect(sql).toContain('c.emisor_id = ANY($2)');
      expect(sql).toContain('e.ruc = $3');
      expect(values.slice(0, 3)).toEqual([
        'A',
        ['emisor-de-B'],
        '1790000000001',
      ]);
    });

    it('un arreglo vacío de emisores no abre el listado a otros tenants', async () => {
      await asTenant('A', () =>
        repo.findComprobantes({ limit: 5, emisorIds: [] }),
      );
      expect(db.query.mock.calls.at(-1)![0]).toContain('c.tenant_id = $1');
    });

    it('SUPERADMIN lista sin filtro de tenant', async () => {
      await TenantContext.runAsSystem(() =>
        repo.findComprobantes({ limit: 5 }),
      );
      expect(db.query.mock.calls.at(-1)![0]).not.toContain('c.tenant_id = $');
    });
  });

  describe('secuencial manual', () => {
    it('adelanta el contador sin retrocederlo', async () => {
      await repo.registrarSecuencialManual('p', '01', '000000123');
      const [sql, values] = db.query.mock.calls[0];
      expect(sql).toContain('GREATEST');
      expect(values).toEqual(['p', '01', 123]);
    });

    it('excluye los estados que liberan el número', async () => {
      await asTenant('A', () =>
        repo.existeSecuencialVigente({
          puntoEmisionId: 'p',
          tipoComprobante: '01',
          ambiente: '2',
          secuencial: '000000009',
        }),
      );
      expect(lastCall()[1]).toContainEqual([
        'DEVUELTA',
        'RECHAZADO',
        'NO AUTORIZADO',
        'ANULADO',
      ]);
    });
  });
});
