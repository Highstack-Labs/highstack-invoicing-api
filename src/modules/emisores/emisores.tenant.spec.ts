import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { EmisoresService } from './emisores.service';
import { EmisoresController } from './emisores.controller';
import { TenantContext, TenantScope } from '../../common/tenant/tenant-context';
import { UserRole } from '../auth/dto/auth.dto';
import { CreateEmisorDto, EmisorAmbiente } from './dto';

describe('Emisores — aislamiento por tenant', () => {
  let db: { query: jest.Mock };
  let service: EmisoresService;

  const row = (tenant: string | null) => ({
    id: 'emisor-1',
    ruc: '0924383631001',
    tenant_id: tenant,
  });
  const user = (rol: UserRole, tenantId: string | null) => ({
    sub: 'u',
    email: 'a@b.ec',
    rol,
    tenantId,
  });
  const dto: CreateEmisorDto = {
    ruc: '0924383631001',
    razonSocial: 'Clínica',
    direccionMatriz: 'Quito',
    ambiente: EmisorAmbiente.PRUEBAS,
    tenantId: 'tenant-1',
  };

  beforeEach(() => {
    db = { query: jest.fn() };
    service = new EmisoresService(db as any, {} as any);
  });

  const accesos: Array<[string, (u: any) => Promise<unknown>]> = [
    ['findOneSecured', (u) => service.findOneSecured('emisor-1', u)],
    [
      'validateEmisorAccess',
      (u) => service.validateEmisorAccess('emisor-1', u),
    ],
    ['validateRucAccess', (u) => service.validateRucAccess('0924383631001', u)],
  ];

  describe.each(accesos)('%s', (_name, access) => {
    it.each([
      ['de otro tenant', 'tenant-2', 'tenant-1'],
      ['huérfano (sin tenant)', null, 'tenant-1'],
      ['con usuario sin tenant', 'tenant-1', null],
      ['huérfano y usuario sin tenant', null, null],
    ])('deniega un emisor %s', async (_n, owner, mine) => {
      db.query.mockResolvedValue({ rows: [row(owner)] });
      await expect(access(user(UserRole.ADMIN, mine))).rejects.toThrow(
        ForbiddenException,
      );
    });

    it('permite el propio', async () => {
      db.query.mockResolvedValue({ rows: [row('tenant-1')] });
      await expect(
        access(user(UserRole.USER, 'tenant-1')),
      ).resolves.toMatchObject({ tenantId: 'tenant-1' });
    });

    it('permite cualquiera a SUPERADMIN', async () => {
      db.query.mockResolvedValue({ rows: [row(null)] });
      await expect(
        access(user(UserRole.SUPERADMIN, null)),
      ).resolves.toBeDefined();
    });
  });

  it.each([undefined, null, ''])(
    'findAllByTenant(%p) no consulta',
    async (tenant) => {
      await expect(service.findAllByTenant(tenant as any, {})).rejects.toThrow(
        ForbiddenException,
      );
      expect(db.query).not.toHaveBeenCalled();
    },
  );

  describe('create', () => {
    it('exige tenant', async () => {
      await expect(
        service.create({ ...dto, tenantId: undefined }),
      ).rejects.toThrow('tenantId');
      expect(db.query).not.toHaveBeenCalled();
    });

    it('comprueba el RUC en toda la plataforma', async () => {
      let scope: TenantScope | undefined;
      db.query.mockImplementationOnce(async () => {
        scope = TenantContext.get();
        return { rows: [row('tenant-2')] };
      });

      await TenantContext.run({ kind: 'tenant', tenantId: 'tenant-1' }, () =>
        expect(service.create(dto)).rejects.toThrow('Ya existe un emisor'),
      );

      expect(scope).toEqual({ kind: 'system' });
      expect(db.query).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['23505', 'Ya existe un emisor con RUC 0924383631001'],
      ['23503', 'El tenant indicado no existe'],
    ])('traduce la restricción %s', async (code, message) => {
      db.query
        .mockResolvedValueOnce({ rows: [] })
        .mockRejectedValueOnce(Object.assign(new Error('pg'), { code }));

      const error = await service.create(dto).catch((e) => e);

      expect(error).toBeInstanceOf(BadRequestException);
      expect(error.message).toBe(message);
    });

    it('no oculta otros errores', async () => {
      db.query
        .mockResolvedValueOnce({ rows: [] })
        .mockRejectedValueOnce(new Error('conexión perdida'));
      await expect(service.create(dto)).rejects.toThrow('conexión perdida');
    });
  });

  describe('EmisoresController.create', () => {
    let create: jest.Mock;
    let controller: EmisoresController;
    beforeEach(() => {
      create = jest.fn().mockResolvedValue({});
      controller = new EmisoresController({ create } as any);
    });

    it.each([UserRole.ADMIN, UserRole.USER])(
      '%s no puede crear en otro tenant',
      async (rol) => {
        await controller.create(
          { ...dto, tenantId: 'tenant-ajeno' },
          user(rol, 'tenant-1'),
        );
        expect(create.mock.calls[0][0].tenantId).toBe('tenant-1');
      },
    );

    it('un usuario sin tenant no puede crear emisores huérfanos', async () => {
      await expect(
        controller.create({ ...dto }, user(UserRole.ADMIN, null)),
      ).rejects.toThrow(ForbiddenException);
      expect(create).not.toHaveBeenCalled();
    });

    it('SUPERADMIN elige el tenant', async () => {
      await controller.create(
        { ...dto, tenantId: 'tenant-7' },
        user(UserRole.SUPERADMIN, null),
      );
      expect(create.mock.calls[0][0].tenantId).toBe('tenant-7');
    });
  });
});
