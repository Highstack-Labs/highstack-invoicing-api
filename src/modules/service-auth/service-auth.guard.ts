import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { DatabaseService } from '../../database/database.service';
import {
  ALLOW_UNPROVISIONED_TENANT_KEY,
  REQUIRED_SCOPES_KEY,
} from './service-auth.constants';
import type { ServiceAuthContext } from './service-auth.types';

export const TENANT_NOT_PROVISIONED = 'TENANT_NOT_PROVISIONED';
export const TENANT_INACTIVE = 'TENANT_INACTIVE';

/** Solo algoritmos asimétricos: facturación nunca puede emitir estos tokens. */
const ALLOWED_ALGORITHMS = ['RS256', 'ES256'] as const;
const CLOCK_TOLERANCE_SECONDS = 5;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Autentica las llamadas del sistema clínico mediante un JWT de corta vida
 * firmado con su clave privada. Falla cerrado si no hay clave configurada.
 */
@Injectable()
export class ServiceAuthGuard implements CanActivate {
  private readonly logger = new Logger(ServiceAuthGuard.name);

  constructor(
    private readonly reflector: Reflector,
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
    private readonly db: DatabaseService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<{
      headers: Record<string, string | undefined>;
      serviceAuth?: ServiceAuthContext;
    }>();
    const targets = [context.getHandler(), context.getClass()];

    const auth = await this.verify(request.headers.authorization);

    const required =
      this.reflector.getAllAndOverride<string[] | undefined>(
        REQUIRED_SCOPES_KEY,
        targets,
      ) ?? [];
    // Una ruta interna sin permisos declarados es un error de programación.
    if (required.length === 0) {
      throw new ForbiddenException('La ruta no declara permisos de servicio');
    }
    const missing = required.filter((s) => !auth.scopes.includes(s));
    if (missing.length > 0) {
      throw new ForbiddenException(
        `El token no tiene los permisos requeridos: ${missing.join(', ')}`,
      );
    }

    const allowUnprovisioned = this.reflector.getAllAndOverride<boolean>(
      ALLOW_UNPROVISIONED_TENANT_KEY,
      targets,
    );
    if (!allowUnprovisioned) {
      await this.assertTenantState(auth.tenantId, required);
    }

    request.serviceAuth = auth;
    return true;
  }

  private async verify(header?: string): Promise<ServiceAuthContext> {
    const publicKey = this.config.get<string>('serviceAuth.publicKey');
    if (!publicKey) {
      this.logger.error(
        'Llamada a la API interna rechazada: SERVICE_AUTH_PUBLIC_KEY no configurada',
      );
      throw new UnauthorizedException(
        'La autenticación de servicio no está configurada',
      );
    }

    const [scheme, token] = header?.split(' ') ?? [];
    if (scheme !== 'Bearer' || !token) {
      throw new UnauthorizedException('Falta el token de servicio');
    }

    let payload: Record<string, unknown>;
    try {
      payload = await this.jwt.verifyAsync<Record<string, unknown>>(token, {
        publicKey,
        algorithms: [...ALLOWED_ALGORITHMS],
        issuer: this.config.get<string>('serviceAuth.issuer'),
        audience: this.config.get<string>('serviceAuth.audience'),
        clockTolerance: CLOCK_TOLERANCE_SECONDS,
      });
    } catch (error) {
      this.logger.warn(
        `Token de servicio rechazado: ${(error as Error).message}`,
      );
      throw new UnauthorizedException('Token de servicio inválido o expirado');
    }

    return this.toContext(payload);
  }

  private toContext(payload: Record<string, unknown>): ServiceAuthContext {
    const { sub, tid, scope, crole, jti, iat, exp } = payload;

    if (typeof iat !== 'number' || typeof exp !== 'number') {
      throw new UnauthorizedException('El token de servicio debe expirar');
    }
    const maxTtl = this.config.get<number>('serviceAuth.maxTtlSeconds', 120);
    if (exp - iat > maxTtl) {
      throw new UnauthorizedException(
        `El token de servicio excede la vida máxima de ${maxTtl} segundos`,
      );
    }
    if (typeof sub !== 'string' || !sub) {
      throw new UnauthorizedException(
        'El token de servicio no indica el actor',
      );
    }
    if (typeof tid !== 'string' || !UUID.test(tid)) {
      throw new UnauthorizedException(
        'El token de servicio no indica un tenant válido',
      );
    }

    const scopes = Array.isArray(scope)
      ? scope.filter((s): s is string => typeof s === 'string')
      : typeof scope === 'string'
        ? scope.split(' ').filter(Boolean)
        : [];

    return {
      tenantId: tid.toLowerCase(),
      actorId: sub,
      scopes,
      clinicRole: typeof crole === 'string' ? crole : undefined,
      tokenId: typeof jti === 'string' ? jti : undefined,
    };
  }

  /**
   * Un tenant suspendido conserva el acceso de lectura (obligación de conservar
   * comprobantes) pero no puede emitir ni cambiar configuración.
   */
  private async assertTenantState(
    tenantId: string,
    required: string[],
  ): Promise<void> {
    const tenant = await this.db.queryOne<{ estado: string }>(
      'SELECT estado FROM tenants WHERE id = $1',
      [tenantId],
    );
    if (!tenant) {
      throw new ForbiddenException(TENANT_NOT_PROVISIONED);
    }
    const readOnly = required.every((s) => s === 'billing:read');
    if (tenant.estado !== 'ACTIVO' && !readOnly) {
      throw new ForbiddenException(TENANT_INACTIVE);
    }
  }
}
