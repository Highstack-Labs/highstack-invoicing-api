import { Pool } from 'pg';
import { DatabaseService } from './database.service';
import { TenantContext } from '../common/tenant/tenant-context';

jest.mock('pg', () => ({ Pool: jest.fn() }));

describe('DatabaseService — Row Level Security', () => {
  let rls: boolean;
  let log: string[];
  let params: unknown[][];
  let client: { query: jest.Mock; release: jest.Mock };
  let pool: any;
  let role: { rolsuper: boolean; rolbypassrls: boolean };
  let protegidas: string;
  let service: DatabaseService;

  beforeEach(() => {
    rls = true;
    log = [];
    params = [];
    role = { rolsuper: false, rolbypassrls: false };
    protegidas = '4';
    client = {
      query: jest.fn(async (text: string, values?: unknown[]) => {
        log.push(`client:${text.trim().split(/\s+/).slice(0, 2).join(' ')}`);
        if (values) params.push(values);
        if (text.startsWith('SELECT boom')) throw new Error('boom');
        return { rows: [{ ok: 1 }], rowCount: 1 };
      }),
      release: jest.fn(),
    };
    pool = {
      on: jest.fn(),
      end: jest.fn(),
      connect: jest.fn(async () => client),
      query: jest.fn(async (text: string) => {
        if (text.includes('pg_roles')) return { rows: [role] };
        if (text.includes('pg_policies')) return { rows: [{ protegidas }] };
        log.push(`pool:${text}`);
        return { rows: [] };
      }),
    };
    (Pool as unknown as jest.Mock).mockImplementation(() => pool);
    service = new DatabaseService({
      get: (key: string, def?: unknown) => (key === 'database.rls' ? rls : def),
    } as any);
  });

  const asTenant = <T>(fn: () => Promise<T>) =>
    TenantContext.run({ kind: 'tenant', tenantId: 'tenant-1' }, fn);

  describe('arranque', () => {
    it('arranca con un rol sin privilegios y políticas presentes', async () => {
      await expect(service.onModuleInit()).resolves.toBeUndefined();
    });

    it.each([
      { rolsuper: true, rolbypassrls: false },
      { rolsuper: false, rolbypassrls: true },
    ])('se niega a arrancar si el rol ignora RLS (%p)', async (r) => {
      role = r;
      await expect(service.onModuleInit()).rejects.toThrow(
        'ignoraría las políticas',
      );
    });

    it('se niega a arrancar si faltan políticas', async () => {
      protegidas = '2';
      await expect(service.onModuleInit()).rejects.toThrow('002_rls.sql');
    });

    it('sin RLS no verifica el rol', async () => {
      rls = false;
      role = { rolsuper: true, rolbypassrls: true };
      await expect(service.onModuleInit()).resolves.toBeUndefined();
    });
  });

  describe('consultas', () => {
    beforeEach(async () => {
      await service.onModuleInit();
      log = [];
    });

    it('declara el tenant dentro de la misma transacción', async () => {
      await asTenant(() => service.query('SELECT 1'));

      expect(log).toEqual([
        'client:BEGIN',
        "client:SELECT set_config('app.tenant_id',",
        'client:SELECT 1',
        'client:COMMIT',
      ]);
      expect(params[0]).toEqual(['tenant-1', 'off']);
    });

    it('en alcance de sistema activa el bypass sin tenant', async () => {
      await TenantContext.runAsSystem(() => service.query('SELECT 1'));
      expect(params[0]).toEqual(['', 'on']);
    });

    it('sin contexto no declara nada (la BD oculta las filas)', async () => {
      await service.query('SELECT 1');
      expect(log).toEqual(['pool:SELECT 1']);
    });

    it('las transacciones explícitas también declaran el tenant', async () => {
      await asTenant(() =>
        service.transaction((c) => c.query('INSERT INTO x')),
      );
      expect(log[1]).toContain('set_config');
      expect(log.at(-1)).toBe('client:COMMIT');
    });

    it('hace rollback y libera la conexión ante un error', async () => {
      await expect(
        asTenant(() => service.query('SELECT boom')),
      ).rejects.toThrow('boom');
      expect(log.at(-1)).toBe('client:ROLLBACK');
      expect(client.release).toHaveBeenCalled();
    });

    it('cada consulta usa el tenant vigente, no el anterior', async () => {
      await asTenant(() => service.query('SELECT 1'));
      await TenantContext.run({ kind: 'tenant', tenantId: 'tenant-2' }, () =>
        service.query('SELECT 1'),
      );
      expect(params.map((p) => p[0])).toEqual(['tenant-1', 'tenant-2']);
    });
  });

  describe('sin RLS', () => {
    beforeEach(async () => {
      rls = false;
      await service.onModuleInit();
      log = [];
    });

    it('consulta directamente por el pool', async () => {
      await asTenant(() => service.query('SELECT 1'));
      expect(log).toEqual(['pool:SELECT 1']);
    });

    it('las transacciones no declaran variables', async () => {
      await asTenant(() => service.transaction((c) => c.query('SELECT 1')));
      expect(log).toEqual(['client:BEGIN', 'client:SELECT 1', 'client:COMMIT']);
    });
  });
});
