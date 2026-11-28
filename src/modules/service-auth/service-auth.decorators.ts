import {
  applyDecorators,
  createParamDecorator,
  ExecutionContext,
  SetMetadata,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth } from '@nestjs/swagger';
import { ServiceAuthGuard } from './service-auth.guard';
import { TenantThrottlerGuard } from './throttler.guards';
import {
  ALLOW_UNPROVISIONED_TENANT_KEY,
  IS_SERVICE_API_KEY,
  REQUIRED_SCOPES_KEY,
} from './service-auth.constants';
import type { ServiceAuthContext, ServiceScope } from './service-auth.types';

/**
 * Marca un controlador como API interna (servidor-a-servidor).
 *
 * El mismo decorador desactiva el JWT de usuario y activa `ServiceAuthGuard`,
 * de modo que una ruta nunca puede quedar sin autenticación por olvido.
 */
export const ServiceApi = () =>
  applyDecorators(
    SetMetadata(IS_SERVICE_API_KEY, true),
    UseGuards(ServiceAuthGuard, TenantThrottlerGuard),
    ApiBearerAuth('service'),
  );

export const RequireScopes = (...scopes: ServiceScope[]) =>
  SetMetadata(REQUIRED_SCOPES_KEY, scopes);

/** Permite la ruta aunque el tenant todavía no exista (aprovisionamiento). */
export const AllowUnprovisionedTenant = () =>
  SetMetadata(ALLOW_UNPROVISIONED_TENANT_KEY, true);

export const ServiceContext = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): ServiceAuthContext =>
    ctx.switchToHttp().getRequest<{ serviceAuth: ServiceAuthContext }>()
      .serviceAuth,
);
