import { Injectable, ExecutionContext } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { Reflector } from '@nestjs/core';
import { IS_PUBLIC_KEY } from '../decorators/public.decorator';
import { IS_SERVICE_API_KEY } from '../../service-auth/service-auth.constants';

/**
 * Guard JWT global. Protege todos los endpoints por defecto.
 * Use @Public() para marcar rutas que no requieren autenticación.
 */
@Injectable()
export class JwtAuthGuard extends AuthGuard('jwt') {
  constructor(private reflector: Reflector) {
    super();
  }

  canActivate(context: ExecutionContext) {
    // Verificar si la ruta está marcada como pública
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);

    if (isPublic) {
      return true;
    }

    // La API interna se autentica con ServiceAuthGuard (ver @ServiceApi)
    const isServiceApi = this.reflector.getAllAndOverride<boolean>(
      IS_SERVICE_API_KEY,
      [context.getHandler(), context.getClass()],
    );
    if (isServiceApi) {
      return true;
    }

    return super.canActivate(context);
  }
}
