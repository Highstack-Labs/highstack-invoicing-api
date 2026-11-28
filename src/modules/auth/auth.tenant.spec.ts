import { UnauthorizedException } from '@nestjs/common';
import { AuthService } from './auth.service';
import { JwtPayload, UserRole } from './dto/auth.dto';

describe('Sesión de usuario — datos vigentes de rol y tenant', () => {
  let db: { queryOne: jest.Mock; query: jest.Mock };
  let jwt: { verify: jest.Mock; sign: jest.Mock; decode: jest.Mock };
  let service: AuthService;

  const antiguo: JwtPayload = {
    sub: 'u-1',
    email: 'a@b.ec',
    rol: UserRole.ADMIN,
    tenantId: 'tenant-viejo',
    type: 'access',
  };
  const enBase = (extra: Record<string, unknown> = {}) => ({
    id: 'u-1',
    activo: true,
    rol: UserRole.ADMIN,
    tenant_id: 'tenant-viejo',
    tenant_estado: 'ACTIVO',
    ...extra,
  });

  beforeEach(() => {
    db = { queryOne: jest.fn(), query: jest.fn() };
    jwt = {
      verify: jest.fn(),
      sign: jest.fn().mockReturnValue('token'),
      decode: jest.fn().mockReturnValue({ exp: 9999999999 }),
    };
    service = new AuthService(
      db as any,
      jwt as any,
      { get: (_k: string, d: unknown) => d } as any,
    );
  });

  it('un usuario movido de tenant pierde el acceso al anterior', async () => {
    db.queryOne.mockResolvedValue(enBase({ tenant_id: 'tenant-nuevo' }));
    await expect(service.validatePayload(antiguo)).resolves.toMatchObject({
      tenantId: 'tenant-nuevo',
    });
  });

  it('un usuario retirado de su tenant queda sin tenant', async () => {
    db.queryOne.mockResolvedValue(
      enBase({ tenant_id: null, tenant_estado: null }),
    );
    const result = await service.validatePayload(antiguo);
    expect(result.tenantId).toBeNull();
  });

  it('una degradación de rol se aplica de inmediato', async () => {
    db.queryOne.mockResolvedValue(enBase({ rol: UserRole.USER }));
    await expect(
      service.validatePayload({ ...antiguo, rol: UserRole.SUPERADMIN }),
    ).resolves.toMatchObject({ rol: UserRole.USER });
  });

  it.each(['INACTIVO', 'SUSPENDIDO'])(
    'rechaza usuarios de un tenant %s',
    async (estado) => {
      db.queryOne.mockResolvedValue(enBase({ tenant_estado: estado }));
      await expect(service.validatePayload(antiguo)).rejects.toThrow(
        'tenant del usuario no está activo',
      );
    },
  );

  it('SUPERADMIN no depende del estado de un tenant', async () => {
    db.queryOne.mockResolvedValue(
      enBase({ rol: UserRole.SUPERADMIN, tenant_estado: 'INACTIVO' }),
    );
    await expect(service.validatePayload(antiguo)).resolves.toBeDefined();
  });

  it('un refresh token no sirve como token de acceso', async () => {
    db.queryOne.mockResolvedValue(enBase());
    await expect(
      service.validatePayload({ ...antiguo, type: 'refresh' }),
    ).rejects.toThrow(UnauthorizedException);
  });

  it('el refresh emite tokens con el tenant y rol actuales', async () => {
    jwt.verify.mockReturnValue({ ...antiguo, type: 'refresh' });
    db.queryOne.mockResolvedValue(
      enBase({ tenant_id: 'tenant-nuevo', rol: UserRole.USER }),
    );

    const result = await service.refreshToken({ refreshToken: 'r' });

    expect(result.user).toMatchObject({
      tenantId: 'tenant-nuevo',
      rol: UserRole.USER,
    });
    for (const [payload] of jwt.sign.mock.calls) {
      expect(payload.tenantId).toBe('tenant-nuevo');
      expect(payload.rol).toBe(UserRole.USER);
    }
  });

  it('el refresh falla si el tenant se desactivó', async () => {
    jwt.verify.mockReturnValue({ ...antiguo, type: 'refresh' });
    db.queryOne.mockResolvedValue(enBase({ tenant_estado: 'INACTIVO' }));
    await expect(service.refreshToken({ refreshToken: 'r' })).rejects.toThrow(
      UnauthorizedException,
    );
    expect(jwt.sign).not.toHaveBeenCalled();
  });
});
