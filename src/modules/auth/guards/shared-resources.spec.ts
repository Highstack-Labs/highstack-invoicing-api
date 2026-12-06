import {
  CallHandler,
  ExecutionContext,
  ForbiddenException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { of, firstValueFrom } from 'rxjs';
import { RolesGuard } from './roles.guard';
import { UserRole } from '../dto/auth.dto';
import { CatalogosAdminController } from '../../catalogos/catalogos-admin.controller';
import { TemplateController } from '../../template/template.controller';
import { ImageController } from '../../image/image.controller';
import { PdfController } from '../../pdf/pdf.controller';
import { DocumentController } from '../../document/document.controller';
import { TenantsController } from '../../tenants/tenants.controller';
import { AuditInterceptor } from '../../../common/interceptors/audit.interceptor';

const guard = new RolesGuard(new Reflector());

const allows = (controller: any, handler: string, rol: UserRole) => {
  try {
    return guard.canActivate({
      getClass: () => controller,
      getHandler: () => controller.prototype[handler],
      switchToHttp: () => ({
        getRequest: () => ({ user: { rol, tenantId: 't' } }),
      }),
    } as unknown as ExecutionContext);
  } catch (error) {
    expect(error).toBeInstanceOf(ForbiddenException);
    return false;
  }
};

// Se usa el descriptor para no ejecutar los getters del prototipo
const handlersOf = (controller: any) =>
  Object.getOwnPropertyNames(controller.prototype).filter((n) => {
    const value = Object.getOwnPropertyDescriptor(
      controller.prototype,
      n,
    )?.value;
    return (
      n !== 'constructor' &&
      typeof value === 'function' &&
      Reflect.getMetadata('path', value) !== undefined
    );
  });

describe('Recursos compartidos por todos los tenants', () => {
  describe.each([
    ['plantillas', TemplateController],
    ['imágenes', ImageController],
    ['PDF genéricos', PdfController],
    ['documentos', DocumentController],
    ['tenants', TenantsController],
  ])('%s', (_n, controller) => {
    it.each(handlersOf(controller))('%s: solo SUPERADMIN', (handler) => {
      expect(allows(controller, handler, UserRole.SUPERADMIN)).toBe(true);
      expect(allows(controller, handler, UserRole.ADMIN)).toBe(false);
      expect(allows(controller, handler, UserRole.USER)).toBe(false);
    });
  });

  describe('catálogo de retenciones', () => {
    it.each(['createRetencion', 'updateRetencion', 'deleteRetencion'])(
      '%s: un ADMIN de tenant no modifica el catálogo global',
      (handler) => {
        expect(allows(CatalogosAdminController, handler, UserRole.ADMIN)).toBe(
          false,
        );
        expect(
          allows(CatalogosAdminController, handler, UserRole.SUPERADMIN),
        ).toBe(true);
      },
    );

    it.each(['listRetenciones', 'getRetencion'])(
      '%s: un ADMIN puede consultar',
      (handler) => {
        expect(allows(CatalogosAdminController, handler, UserRole.ADMIN)).toBe(
          true,
        );
        expect(allows(CatalogosAdminController, handler, UserRole.USER)).toBe(
          false,
        );
      },
    );
  });
});

describe('Auditoría de llamadas de servicio', () => {
  const run = async (request: Record<string, unknown>) => {
    const log = jest.fn();
    const interceptor = new AuditInterceptor({ log } as any);
    await firstValueFrom(
      interceptor.intercept(
        {
          switchToHttp: () => ({
            getRequest: () => ({
              method: 'POST',
              url: '/internal/v1/facturas',
              params: {},
              headers: {},
              ...request,
            }),
            getResponse: () => ({ statusCode: 201 }),
          }),
        } as unknown as ExecutionContext,
        { handle: () => of({}) } as CallHandler,
      ),
    );
    return log.mock.calls[0][0];
  };

  it('registra el tenant y el actor externo sin usar usuario_id', async () => {
    const entry = await run({
      serviceAuth: { tenantId: 'ten-a', actorId: 'u-clinica', tokenId: 'j' },
    });
    expect(entry.tenantId).toBe('ten-a');
    expect(entry.usuarioId).toBeUndefined();
    expect(entry.metadata).toMatchObject({
      actorExterno: 'u-clinica',
      tokenId: 'j',
    });
  });

  it('mantiene el registro de usuarios locales', async () => {
    const entry = await run({ user: { sub: 'u', tenantId: 'ten-b' } });
    expect(entry).toMatchObject({ usuarioId: 'u', tenantId: 'ten-b' });
    expect(entry.metadata.actorExterno).toBeUndefined();
  });
});
