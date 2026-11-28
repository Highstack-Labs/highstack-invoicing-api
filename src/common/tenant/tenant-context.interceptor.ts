import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { Observable } from 'rxjs';
import { TenantContext, TenantScope } from './tenant-context';
import type { ServiceAuthContext } from '../../modules/service-auth/service-auth.types';
import { UserRole } from '../../modules/auth/dto/auth.dto';

export interface ScopedRequest {
  serviceAuth?: ServiceAuthContext;
  user?: { sub?: string; rol?: string; tenantId?: string | null };
}

/**
 * Deriva el alcance de datos de una petición ya autenticada.
 * El tenant sale SIEMPRE del token verificado, nunca del body ni de la URL.
 */
export function scopeFromRequest(
  request: ScopedRequest,
): TenantScope | undefined {
  if (request.serviceAuth) {
    return {
      kind: 'tenant',
      tenantId: request.serviceAuth.tenantId,
      actorId: request.serviceAuth.actorId,
    };
  }

  const user = request.user;
  if (!user) return undefined;

  if (user.rol === UserRole.SUPERADMIN) {
    return { kind: 'system', actorId: user.sub };
  }
  if (user.tenantId) {
    return { kind: 'tenant', tenantId: user.tenantId, actorId: user.sub };
  }
  // Usuario sin tenant: sin alcance → cualquier acceso a datos de tenant falla.
  return undefined;
}

/** Interceptor global: se ejecuta después de los guards y envuelve al handler. */
@Injectable()
export class TenantContextInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') return next.handle();

    const scope = scopeFromRequest(
      context.switchToHttp().getRequest<ScopedRequest>(),
    );
    if (!scope) return next.handle();

    return new Observable((subscriber) =>
      TenantContext.run(scope, () => next.handle().subscribe(subscriber)),
    );
  }
}
