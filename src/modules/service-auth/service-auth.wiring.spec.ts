import {
  Controller,
  ExecutionContext,
  ForbiddenException,
  Get,
} from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import { ThrottlerGuard } from '@nestjs/throttler';
import { generateKeyPairSync } from 'node:crypto';
import { ServiceApi } from './service-auth.decorators';
import { ServiceAuthGuard } from './service-auth.guard';
import { AppThrottlerGuard, TenantThrottlerGuard } from './throttler.guards';
import {
  IS_SERVICE_API_KEY,
  REQUIRED_SCOPES_KEY,
} from './service-auth.constants';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { parsePublicKey } from '../../config/public-key';
import { corsOptionsDelegate, CorsResult } from '../../common/http/cors';
import { InternalBillingController } from '../internal-api/internal-billing.controller';
import { InternalConfigController } from '../internal-api/internal-config.controller';

@ServiceApi()
@Controller('x')
class ServiceController {
  @Get()
  get() {}
}

class UserController {
  get() {}
}

const contextFor = (cls: any) =>
  ({
    getClass: () => cls,
    getHandler: () => cls.prototype.get,
  }) as unknown as ExecutionContext;

describe('@ServiceApi', () => {
  it('marca la ruta y a la vez exige ServiceAuthGuard (no queda abierta)', () => {
    expect(Reflect.getMetadata(IS_SERVICE_API_KEY, ServiceController)).toBe(
      true,
    );
    const guards = Reflect.getMetadata(GUARDS_METADATA, ServiceController);
    expect(guards).toEqual([ServiceAuthGuard, TenantThrottlerGuard]);
  });

  describe.each([
    ['InternalBillingController', InternalBillingController],
    ['InternalConfigController', InternalConfigController],
  ])('%s', (_name, controller) => {
    const handlers = Object.getOwnPropertyNames(controller.prototype).filter(
      (n) =>
        n !== 'constructor' &&
        Reflect.getMetadata('path', (controller.prototype as any)[n]) !==
          undefined,
    );

    it('es API de servicio con prefijo internal/v1', () => {
      expect(Reflect.getMetadata(IS_SERVICE_API_KEY, controller)).toBe(true);
      expect(Reflect.getMetadata('path', controller)).toBe('internal/v1');
      expect(handlers.length).toBeGreaterThan(5);
    });

    it.each(handlers)('%s declara los permisos que exige', (name) => {
      const scopes = Reflect.getMetadata(
        REQUIRED_SCOPES_KEY,
        (controller.prototype as any)[name],
      );
      expect(scopes?.length).toBeGreaterThan(0);
    });
  });

  it('toda ruta que modifica configuración exige billing:admin', () => {
    for (const name of [
      'upsertTenant',
      'upsertEmisor',
      'subirCertificado',
      'upsertPunto',
      'upsertWebhook',
    ]) {
      expect(
        Reflect.getMetadata(
          REQUIRED_SCOPES_KEY,
          (InternalConfigController.prototype as any)[name],
        ),
      ).toEqual(['billing:admin']);
    }
  });
});

describe('JwtAuthGuard con rutas de servicio', () => {
  it('cede la autenticación a ServiceAuthGuard', () => {
    const guard = new JwtAuthGuard(new Reflector());
    expect(guard.canActivate(contextFor(ServiceController))).toBe(true);
  });

  it('una ruta normal sigue pasando por el JWT de usuario', () => {
    const guard = new JwtAuthGuard(new Reflector());
    const passport = jest
      .spyOn(Object.getPrototypeOf(JwtAuthGuard.prototype), 'canActivate')
      .mockReturnValue(false);

    expect(guard.canActivate(contextFor(UserController))).toBe(false);
    expect(passport).toHaveBeenCalled();
    passport.mockRestore();
  });
});

describe('límites de peticiones', () => {
  const build = <T>(Cls: new (...a: any[]) => T) =>
    new Cls({ throttlers: [] }, {}, new Reflector()) as any;

  it('el límite global por IP no se aplica a la API interna', async () => {
    await expect(
      build(AppThrottlerGuard).shouldSkip(contextFor(ServiceController)),
    ).resolves.toBe(true);
  });

  it('el resto de rutas conserva el límite global', async () => {
    const parent = jest
      .spyOn(ThrottlerGuard.prototype as any, 'shouldSkip')
      .mockResolvedValue(false);
    await expect(
      build(AppThrottlerGuard).shouldSkip(contextFor(UserController)),
    ).resolves.toBe(false);
    parent.mockRestore();
  });

  it('la API interna cuenta por tenant, no por IP del servidor clínico', async () => {
    const guard = build(TenantThrottlerGuard);
    const a = await guard.getTracker({
      ip: '10.0.0.1',
      serviceAuth: { tenantId: 'a' },
    });
    const b = await guard.getTracker({
      ip: '10.0.0.1',
      serviceAuth: { tenantId: 'b' },
    });
    expect([a, b]).toEqual(['tenant:a', 'tenant:b']);
  });

  it('sin identidad de servicio cuenta por IP', async () => {
    await expect(
      build(TenantThrottlerGuard).getTracker({ ip: '10.0.0.1' }),
    ).resolves.toBe('ip:10.0.0.1');
  });
});

describe('parsePublicKey', () => {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });

  it('vacía deshabilita la API interna', () => {
    expect(parsePublicKey('  ')).toBe('');
  });

  it('acepta PEM con saltos reales', () => {
    expect(parsePublicKey(publicKey)).toBe(publicKey.trim());
  });

  it('acepta PEM con \\n literales', () => {
    expect(parsePublicKey(publicKey.replace(/\n/g, '\\n'))).toContain(
      '-----BEGIN PUBLIC KEY-----\n',
    );
  });

  it('acepta base64 del PEM', () => {
    expect(parsePublicKey(Buffer.from(publicKey).toString('base64'))).toBe(
      publicKey,
    );
  });

  it('rechaza valores que no son una clave', () => {
    expect(() => parsePublicKey('hola')).toThrow('SERVICE_AUTH_PUBLIC_KEY');
  });

  it('rechaza que se configure una clave privada', () => {
    expect(() => parsePublicKey(privateKey)).toThrow('clave pública');
  });
});

describe('CORS', () => {
  const evaluate = (url: string, origin?: string) => {
    let result: { error: Error | null; options?: CorsResult } = {
      error: null,
    };
    corsOptionsDelegate({ allowedOrigins: ['https://app.ec'] })(
      { url, headers: { origin } },
      (error, options) => (result = { error, options }),
    );
    return result;
  };

  describe('API interna', () => {
    it('acepta llamadas servidor-a-servidor sin Origin', () => {
      const r = evaluate('/internal/v1/facturas');
      expect(r.error).toBeNull();
      expect(r.options?.origin).toBe(false);
    });

    it.each(['https://app.ec', 'https://malo.ec'])(
      'rechaza llamadas desde navegador con 403 (%s)',
      (origin) => {
        const { error } = evaluate('/internal/v1/facturas', origin);
        expect(error).toBeInstanceOf(ForbiddenException);
        expect((error as ForbiddenException).getStatus()).toBe(403);
      },
    );

    it('permite declarar la cabecera Idempotency-Key', () => {
      expect(
        evaluate('/internal/v1/facturas').options?.allowedHeaders,
      ).toContain('Idempotency-Key');
    });
  });

  describe('rutas públicas', () => {
    it('admite peticiones sin Origin (curl, healthchecks, servidor-a-servidor)', () => {
      for (const url of ['/status', '/sri/comprobantes']) {
        const r = evaluate(url);
        expect(r.error).toBeNull();
        expect(r.options?.origin).toBe(false);
      }
    });

    it('admite un origen permitido con cabeceras CORS', () => {
      const r = evaluate('/sri/comprobantes', 'https://app.ec');
      expect(r.error).toBeNull();
      expect(r.options?.origin).toBe(true);
    });

    it('un origen no permitido no lanza error y no recibe cabeceras CORS', () => {
      const r = evaluate('/sri/comprobantes', 'https://malo.ec');
      expect(r.error).toBeNull();
      expect(r.options?.origin).toBe(false);
    });

    it('una ruta que solo contiene "internal" no se trata como interna', () => {
      const r = evaluate('/sri/x?next=/internal/', 'https://app.ec');
      expect(r.error).toBeNull();
      expect(r.options?.origin).toBe(true);
    });
  });
});
