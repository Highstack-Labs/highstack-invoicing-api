import {
  CallHandler,
  ExecutionContext,
  ForbiddenException,
} from '@nestjs/common';
import { defer, firstValueFrom, throwError } from 'rxjs';
import { TenantContext } from './tenant-context';
import {
  scopeFromRequest,
  TenantContextInterceptor,
} from './tenant-context.interceptor';
import { UserRole } from '../../modules/auth/dto/auth.dto';

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

describe('TenantContext', () => {
  it('no tiene alcance fuera de run()', () => {
    expect(TenantContext.get()).toBeUndefined();
  });

  it('require() y tenantFilter() fallan cerrado sin contexto', () => {
    expect(() => TenantContext.require()).toThrow(ForbiddenException);
    expect(() => TenantContext.tenantFilter()).toThrow(ForbiddenException);
  });

  it('tenantFilter() devuelve el tenant en alcance de tenant', () => {
    TenantContext.run({ kind: 'tenant', tenantId: 't-1' }, () => {
      expect(TenantContext.tenantFilter()).toBe('t-1');
    });
  });

  it('tenantFilter() devuelve null en alcance de sistema', () => {
    TenantContext.runAsSystem(() => {
      expect(TenantContext.tenantFilter()).toBeNull();
    });
  });

  it.each([
    ['tenant vacío', { kind: 'tenant', tenantId: '' }],
    ['tenant ausente', { kind: 'tenant' }],
    ['tipo desconocido', { kind: 'otro' }],
    ['indefinido', undefined],
  ])('rechaza un alcance inválido: %s', (_n, scope) => {
    const fn = jest.fn();
    expect(() => TenantContext.run(scope as any, fn)).toThrow(
      ForbiddenException,
    );
    expect(fn).not.toHaveBeenCalled();
  });

  it('se propaga a través de await y temporizadores', async () => {
    await TenantContext.run({ kind: 'tenant', tenantId: 't-1' }, async () => {
      await tick(5);
      await Promise.resolve();
      expect(TenantContext.tenantFilter()).toBe('t-1');
    });
    expect(TenantContext.get()).toBeUndefined();
  });

  it('operaciones concurrentes nunca ven el tenant de otra', async () => {
    const results = await Promise.all(
      Array.from({ length: 50 }, (_, i) =>
        TenantContext.run({ kind: 'tenant', tenantId: `t-${i}` }, async () => {
          await tick(Math.floor(Math.random() * 10));
          return TenantContext.tenantFilter();
        }),
      ),
    );
    expect(results).toEqual(results.map((_, i) => `t-${i}`));
  });

  it('runAsSystem anidado restaura el tenant al salir', () => {
    TenantContext.run({ kind: 'tenant', tenantId: 't-1' }, () => {
      TenantContext.runAsSystem(() =>
        expect(TenantContext.tenantFilter()).toBeNull(),
      );
      expect(TenantContext.tenantFilter()).toBe('t-1');
    });
  });
});

describe('scopeFromRequest', () => {
  const serviceAuth = { tenantId: 't-svc', actorId: 'u-clinica', scopes: [] };

  it('usa el tenant del token de servicio', () => {
    expect(scopeFromRequest({ serviceAuth })).toEqual({
      kind: 'tenant',
      tenantId: 't-svc',
      actorId: 'u-clinica',
    });
  });

  it('el token de servicio tiene prioridad sobre cualquier req.user', () => {
    const scope = scopeFromRequest({
      serviceAuth,
      user: { sub: 'x', rol: UserRole.SUPERADMIN },
    });
    expect(scope).toMatchObject({ kind: 'tenant', tenantId: 't-svc' });
  });

  it('SUPERADMIN obtiene alcance de sistema', () => {
    expect(
      scopeFromRequest({ user: { sub: 'sa', rol: UserRole.SUPERADMIN } }),
    ).toEqual({ kind: 'system', actorId: 'sa' });
  });

  it.each([UserRole.ADMIN, UserRole.USER])(
    '%s queda limitado a su tenant',
    (rol) => {
      expect(
        scopeFromRequest({ user: { sub: 'u', rol, tenantId: 't-9' } }),
      ).toEqual({ kind: 'tenant', tenantId: 't-9', actorId: 'u' });
    },
  );

  it.each([null, undefined, ''])(
    'usuario no SUPERADMIN con tenantId=%p no obtiene alcance',
    (tenantId) => {
      expect(
        scopeFromRequest({
          user: { sub: 'u', rol: UserRole.ADMIN, tenantId },
        }),
      ).toBeUndefined();
    },
  );

  it('petición anónima no obtiene alcance', () => {
    expect(scopeFromRequest({})).toBeUndefined();
  });
});

describe('TenantContextInterceptor', () => {
  const interceptor = new TenantContextInterceptor();

  const contextFor = (request: unknown, type = 'http') =>
    ({
      getType: () => type,
      switchToHttp: () => ({ getRequest: () => request }),
    }) as unknown as ExecutionContext;

  const handlerThatReadsScope: CallHandler = {
    handle: () =>
      defer(async () => {
        await tick(2);
        return TenantContext.get();
      }),
  };

  it('el handler se ejecuta dentro del tenant de la petición', async () => {
    const scope = await firstValueFrom(
      interceptor.intercept(
        contextFor({ user: { sub: 'u', rol: 'ADMIN', tenantId: 't-1' } }),
        handlerThatReadsScope,
      ),
    );
    expect(scope).toMatchObject({ kind: 'tenant', tenantId: 't-1' });
    expect(TenantContext.get()).toBeUndefined();
  });

  it('peticiones simultáneas mantienen alcances separados', async () => {
    const scopes = await Promise.all(
      ['a', 'b', 'c'].map((tenantId) =>
        firstValueFrom(
          interceptor.intercept(
            contextFor({ user: { sub: 'u', rol: 'USER', tenantId } }),
            handlerThatReadsScope,
          ),
        ),
      ),
    );
    expect(scopes.map((s: any) => s.tenantId)).toEqual(['a', 'b', 'c']);
  });

  it('sin alcance deja pasar sin contexto', async () => {
    await expect(
      firstValueFrom(
        interceptor.intercept(contextFor({}), handlerThatReadsScope),
      ),
    ).resolves.toBeUndefined();
  });

  it('ignora contextos que no son HTTP', async () => {
    await expect(
      firstValueFrom(
        interceptor.intercept(
          contextFor({ user: { rol: 'SUPERADMIN' } }, 'rpc'),
          handlerThatReadsScope,
        ),
      ),
    ).resolves.toBeUndefined();
  });

  it('propaga los errores del handler', async () => {
    await expect(
      firstValueFrom(
        interceptor.intercept(contextFor({ user: { rol: 'SUPERADMIN' } }), {
          handle: () => throwError(() => new Error('falló')),
        }),
      ),
    ).rejects.toThrow('falló');
  });
});
