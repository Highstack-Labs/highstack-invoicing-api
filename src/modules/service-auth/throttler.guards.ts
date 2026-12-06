import { ExecutionContext, Injectable } from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';
import { IS_SERVICE_API_KEY } from './service-auth.constants';
import type { ServiceAuthContext } from './service-auth.types';

/**
 * Límite global por IP. No aplica a la API interna: todas las clínicas llegan
 * desde la misma IP (el servidor clínico) y compartirían un único contador.
 */
@Injectable()
export class AppThrottlerGuard extends ThrottlerGuard {
  protected async shouldSkip(context: ExecutionContext): Promise<boolean> {
    const isServiceApi = this.reflector.getAllAndOverride<boolean>(
      IS_SERVICE_API_KEY,
      [context.getHandler(), context.getClass()],
    );
    return isServiceApi ? true : super.shouldSkip(context);
  }
}

/** Límite por tenant para la API interna. Corre después de ServiceAuthGuard. */
@Injectable()
export class TenantThrottlerGuard extends ThrottlerGuard {
  protected getTracker(req: Record<string, any>): Promise<string> {
    const auth = req.serviceAuth as ServiceAuthContext | undefined;
    return Promise.resolve(
      auth ? `tenant:${auth.tenantId}` : `ip:${String(req.ip)}`,
    );
  }
}
