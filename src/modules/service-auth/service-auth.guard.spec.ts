import {
  ExecutionContext,
  ForbiddenException,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { generateKeyPairSync } from 'node:crypto';
import { ServiceAuthGuard } from './service-auth.guard';
import {
  ALLOW_UNPROVISIONED_TENANT_KEY,
  REQUIRED_SCOPES_KEY,
} from './service-auth.constants';

const rsa = () =>
  generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });

describe('ServiceAuthGuard', () => {
  const clinic = rsa();
  const attacker = rsa();
  const jwt = new JwtService({});
  const TENANT = '3f1b2c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';

  let config: Record<string, unknown>;
  let db: { queryOne: jest.Mock };
  let required: string[] | undefined;
  let allowUnprovisioned: boolean;
  let guard: ServiceAuthGuard;
  let request: any;

  beforeEach(() => {
    config = {
      'serviceAuth.publicKey': clinic.publicKey,
      'serviceAuth.issuer': 'medical-api',
      'serviceAuth.audience': 'billing-api',
      'serviceAuth.maxTtlSeconds': 120,
    };
    db = { queryOne: jest.fn().mockResolvedValue({ estado: 'ACTIVO' }) };
    required = ['billing:emit'];
    allowUnprovisioned = false;
    const reflector = {
      getAllAndOverride: (key: string) => {
        if (key === REQUIRED_SCOPES_KEY) return required;
        if (key === ALLOW_UNPROVISIONED_TENANT_KEY) return allowUnprovisioned;
        return undefined;
      },
    } as unknown as Reflector;
    guard = new ServiceAuthGuard(
      reflector,
      jwt,
      { get: (k: string, d?: unknown) => config[k] ?? d } as any,
      db as any,
    );
  });

  function token(
    claims: Record<string, unknown> = {},
    options: Record<string, unknown> = {},
  ): string {
    const payload = {
      sub: 'user-clinica-1',
      tid: TENANT,
      scope: ['billing:emit'],
      crole: 'OWNER',
      ...claims,
    };
    for (const [k, v] of Object.entries(payload)) {
      if (v === undefined) delete (payload as any)[k];
    }
    return jwt.sign(payload, {
      privateKey: clinic.privateKey,
      algorithm: 'RS256',
      issuer: 'medical-api',
      audience: 'billing-api',
      expiresIn: 60,
      jwtid: 'jti-1',
      ...options,
    } as any);
  }

  function run(authorization?: string) {
    request = { headers: { authorization } };
    return guard.canActivate({
      switchToHttp: () => ({ getRequest: () => request }),
      getHandler: () => undefined,
      getClass: () => undefined,
    } as unknown as ExecutionContext);
  }

  const bearer = (...args: Parameters<typeof token>) =>
    `Bearer ${token(...args)}`;

  describe('token válido', () => {
    it('adjunta tenant, actor y permisos verificados', async () => {
      await expect(run(bearer())).resolves.toBe(true);
      expect(request.serviceAuth).toEqual({
        tenantId: TENANT,
        actorId: 'user-clinica-1',
        scopes: ['billing:emit'],
        clinicRole: 'OWNER',
        tokenId: 'jti-1',
      });
    });

    it('acepta scope como cadena separada por espacios', async () => {
      required = ['billing:emit', 'billing:read'];
      await expect(
        run(bearer({ scope: 'billing:read billing:emit' })),
      ).resolves.toBe(true);
    });

    it('normaliza el tenant a minúsculas', async () => {
      await run(bearer({ tid: TENANT.toUpperCase() }));
      expect(request.serviceAuth.tenantId).toBe(TENANT);
    });
  });

  describe('autenticación', () => {
    it('falla cerrado si no hay clave pública configurada', async () => {
      config['serviceAuth.publicKey'] = '';
      await expect(run(bearer())).rejects.toThrow('no está configurada');
    });

    it.each([
      ['sin cabecera', undefined],
      ['esquema Basic', 'Basic abc'],
      ['Bearer vacío', 'Bearer '],
      ['texto que no es JWT', 'Bearer no-es-un-jwt'],
    ])('rechaza %s', async (_n, header) => {
      await expect(run(header)).rejects.toThrow(UnauthorizedException);
    });

    it('rechaza una firma de otra clave', async () => {
      await expect(
        run(bearer({}, { privateKey: attacker.privateKey })),
      ).rejects.toThrow(UnauthorizedException);
    });

    it('rechaza HS256 firmado con la clave pública (confusión de algoritmo)', async () => {
      const forged = jwt.sign(
        { sub: 'x', tid: TENANT, scope: ['billing:emit'] },
        {
          secret: clinic.publicKey,
          algorithm: 'HS256',
          issuer: 'medical-api',
          audience: 'billing-api',
          expiresIn: 60,
        },
      );
      await expect(run(`Bearer ${forged}`)).rejects.toThrow(
        UnauthorizedException,
      );
    });

    it('rechaza un token sin firma (alg none)', async () => {
      const b64 = (o: unknown) =>
        Buffer.from(JSON.stringify(o)).toString('base64url');
      const now = Math.floor(Date.now() / 1000);
      const unsigned = `${b64({ alg: 'none', typ: 'JWT' })}.${b64({
        sub: 'x',
        tid: TENANT,
        scope: ['billing:emit'],
        iss: 'medical-api',
        aud: 'billing-api',
        iat: now,
        exp: now + 60,
      })}.`;
      await expect(run(`Bearer ${unsigned}`)).rejects.toThrow(
        UnauthorizedException,
      );
    });

    it('rechaza el token de sesión de un usuario del sistema clínico', async () => {
      const sessionToken = jwt.sign(
        { sub: 'u', email: 'a@b.ec', role: 'ADMIN' },
        { secret: 'secreto-del-sistema-clinico-32-caracteres', expiresIn: 900 },
      );
      await expect(run(`Bearer ${sessionToken}`)).rejects.toThrow(
        UnauthorizedException,
      );
    });

    it('rechaza otro emisor', async () => {
      await expect(run(bearer({}, { issuer: 'otro' }))).rejects.toThrow(
        UnauthorizedException,
      );
    });

    it('rechaza un token destinado a otra audiencia', async () => {
      await expect(run(bearer({}, { audience: 'otra-api' }))).rejects.toThrow(
        UnauthorizedException,
      );
    });

    it('rechaza un token expirado', async () => {
      const now = Math.floor(Date.now() / 1000);
      const expired = jwt.sign(
        {
          sub: 'x',
          tid: TENANT,
          scope: ['billing:emit'],
          iat: now - 120,
          exp: now - 60,
        },
        {
          privateKey: clinic.privateKey,
          algorithm: 'RS256',
          issuer: 'medical-api',
          audience: 'billing-api',
        },
      );
      await expect(run(`Bearer ${expired}`)).rejects.toThrow(
        UnauthorizedException,
      );
    });

    it('rechaza un token sin expiración', async () => {
      const eternal = jwt.sign(
        { sub: 'x', tid: TENANT, scope: ['billing:emit'] },
        {
          privateKey: clinic.privateKey,
          algorithm: 'RS256',
          issuer: 'medical-api',
          audience: 'billing-api',
        },
      );
      await expect(run(`Bearer ${eternal}`)).rejects.toThrow('debe expirar');
    });

    it('rechaza una vida superior al máximo', async () => {
      await expect(run(bearer({}, { expiresIn: 3600 }))).rejects.toThrow(
        'vida máxima',
      );
    });
  });

  describe('claims', () => {
    it('exige actor', async () => {
      await expect(run(bearer({ sub: undefined }))).rejects.toThrow('actor');
    });

    it.each([
      undefined,
      '',
      'clinica-1',
      '*',
      "3f1b2c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d' OR '1'='1",
      42,
    ])('rechaza tid=%p', async (tid) => {
      await expect(run(bearer({ tid }))).rejects.toThrow('tenant válido');
      expect(db.queryOne).not.toHaveBeenCalled();
    });
  });

  describe('permisos', () => {
    it.each([
      ['sin scope', undefined],
      ['scope vacío', []],
      ['otro permiso', ['billing:read']],
      ['tipo incorrecto', { 'billing:emit': true }],
    ])('rechaza %s', async (_n, scope) => {
      await expect(run(bearer({ scope }))).rejects.toThrow(ForbiddenException);
    });

    it('exige todos los permisos declarados', async () => {
      required = ['billing:emit', 'billing:admin'];
      await expect(run(bearer())).rejects.toThrow('billing:admin');
    });

    it.each([undefined, []])(
      'rechaza una ruta que no declara permisos (%p)',
      async (declared) => {
        required = declared as any;
        await expect(run(bearer())).rejects.toThrow('no declara permisos');
      },
    );
  });

  describe('estado del tenant', () => {
    it('rechaza un tenant no aprovisionado', async () => {
      db.queryOne.mockResolvedValue(null);
      await expect(run(bearer())).rejects.toThrow('TENANT_NOT_PROVISIONED');
    });

    it('consulta únicamente el tenant del token', async () => {
      await run(bearer());
      expect(db.queryOne).toHaveBeenCalledWith(expect.any(String), [TENANT]);
    });

    it.each(['SUSPENDIDO', 'INACTIVO'])(
      'un tenant %s no puede emitir',
      async (estado) => {
        db.queryOne.mockResolvedValue({ estado });
        await expect(run(bearer())).rejects.toThrow('TENANT_INACTIVE');
      },
    );

    it('un tenant suspendido conserva la lectura', async () => {
      db.queryOne.mockResolvedValue({ estado: 'SUSPENDIDO' });
      required = ['billing:read'];
      await expect(run(bearer({ scope: ['billing:read'] }))).resolves.toBe(
        true,
      );
    });

    it('la ruta de aprovisionamiento no exige que exista', async () => {
      allowUnprovisioned = true;
      db.queryOne.mockResolvedValue(null);
      required = ['billing:admin'];
      await expect(run(bearer({ scope: ['billing:admin'] }))).resolves.toBe(
        true,
      );
      expect(db.queryOne).not.toHaveBeenCalled();
    });

    it('no deja identidad en la petición cuando rechaza', async () => {
      db.queryOne.mockResolvedValue(null);
      await expect(run(bearer())).rejects.toThrow();
      expect(request.serviceAuth).toBeUndefined();
    });
  });
});
