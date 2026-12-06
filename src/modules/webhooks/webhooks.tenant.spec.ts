import { ForbiddenException } from '@nestjs/common';
import { WebhooksService } from './webhooks.service';
import { WebhooksController } from './webhooks.controller';
import { WebhookProcessor } from './webhook.processor';
import { TenantContext, TenantScope } from '../../common/tenant/tenant-context';
import { UserRole } from '../auth/dto/auth.dto';

describe('Webhooks — aislamiento por tenant', () => {
  describe('despacho de eventos', () => {
    let db: { query: jest.Mock };
    let queue: { add: jest.Mock };
    let service: WebhooksService;
    let scope: TenantScope | undefined;

    beforeEach(() => {
      db = {
        query: jest.fn(async () => {
          scope = TenantContext.get();
          return { rows: [{ id: 'wh', url: 'u', secreto: 's' }] };
        }),
      };
      queue = { add: jest.fn() };
      service = new WebhooksService(db as any, queue as any);
    });

    const handlers: Array<[string, (p: any) => Promise<void>]> = [
      ['comprobante.autorizado', (p) => service.handleComprobanteAutorizado(p)],
      ['comprobante.rechazado', (p) => service.handleComprobanteRechazado(p)],
      ['comprobante.anulado', (p) => service.handleComprobanteAnulado(p)],
      [
        'comprobante.persistencia_fallida',
        (p) => service.handleComprobantePersistenciaFallida(p),
      ],
    ];

    describe.each(handlers)('%s', (evento, handle) => {
      it('solo busca webhooks del tenant y emisor del evento', async () => {
        await handle({ tenantId: 't-1', emisorId: 'e-1', claveAcceso: 'c' });

        const [sql, values] = db.query.mock.calls[0] as any;
        expect(sql).toContain('(tenant_id IS NULL OR tenant_id = $2)');
        expect(sql).toContain('(emisor_id IS NULL OR emisor_id = $3)');
        expect(values).toEqual([evento, 't-1', 'e-1']);
      });

      it('sin tenant ni emisor las condiciones siguen aplicadas', async () => {
        await handle({ claveAcceso: 'c' });

        const [sql, values] = db.query.mock.calls[0] as any;
        expect(sql).toContain('tenant_id = $2');
        expect(sql).toContain('emisor_id = $3');
        expect(values).toEqual([evento, null, null]);
      });
    });

    it('busca en alcance de sistema aunque lo emita un tenant', async () => {
      await TenantContext.run({ kind: 'tenant', tenantId: 't-1' }, () =>
        service.emit('comprobante.autorizado', { tenantId: 't-1' }),
      );
      expect(scope).toEqual({ kind: 'system' });
    });

    it('el registro del envío se escribe en alcance de sistema', async () => {
      const insert = jest.fn(async () => {
        scope = TenantContext.get();
      });
      const processor = new WebhookProcessor({ query: insert } as any);
      const fetchMock = jest
        .spyOn(global, 'fetch')
        .mockResolvedValue(new Response('ok', { status: 200 }));

      await processor.process({
        attemptsMade: 0,
        data: {
          configId: 'wh',
          url: 'http://clinica.local/hook',
          secreto: 's',
          evento: 'comprobante.autorizado',
          payload: { tenantId: 't-1' },
        },
      } as any);

      expect(insert).toHaveBeenCalled();
      expect(scope).toEqual({ kind: 'system' });
      fetchMock.mockRestore();
    });
  });

  describe('controlador', () => {
    let webhooks: Record<string, jest.Mock>;
    let emisores: { validateEmisorAccess: jest.Mock };
    let controller: WebhooksController;
    const dto = {
      nombre: 'n',
      url: 'https://x.ec',
      eventos: ['comprobante.autorizado' as const],
    };
    const user = (rol: UserRole, tenantId: string | null) => ({
      sub: 'u',
      email: 'a@b.ec',
      rol,
      tenantId,
    });

    beforeEach(() => {
      webhooks = {
        create: jest.fn(),
        findAll: jest.fn(),
        findAllByTenant: jest.fn(),
      };
      emisores = { validateEmisorAccess: jest.fn() };
      controller = new WebhooksController(
        webhooks as any,
        emisores as any,
        {} as any,
      );
    });

    it('un usuario sin tenant no lista webhooks', async () => {
      await expect(
        controller.findAll(undefined, user(UserRole.ADMIN, null)),
      ).rejects.toThrow(ForbiddenException);
      expect(webhooks.findAllByTenant).not.toHaveBeenCalled();
      expect(webhooks.findAll).not.toHaveBeenCalled();
    });

    it('un usuario sin tenant no crea webhooks de plataforma', async () => {
      await expect(
        controller.create(dto, user(UserRole.ADMIN, null)),
      ).rejects.toThrow(ForbiddenException);
      expect(webhooks.create).not.toHaveBeenCalled();
    });

    it('el webhook de un emisor pertenece al tenant del emisor', async () => {
      emisores.validateEmisorAccess.mockResolvedValue({ tenantId: 't-emisor' });

      await controller.create(
        { ...dto, emisorId: 'e' },
        user(UserRole.SUPERADMIN, null),
      );

      expect(webhooks.create).toHaveBeenCalledWith(
        expect.anything(),
        't-emisor',
      );
    });

    it('no crea un webhook sobre un emisor ajeno', async () => {
      emisores.validateEmisorAccess.mockRejectedValue(new ForbiddenException());
      await expect(
        controller.create(
          { ...dto, emisorId: 'ajeno' },
          user(UserRole.ADMIN, 't-1'),
        ),
      ).rejects.toThrow(ForbiddenException);
      expect(webhooks.create).not.toHaveBeenCalled();
    });

    it('solo SUPERADMIN crea un webhook de plataforma', async () => {
      await controller.create(dto, user(UserRole.SUPERADMIN, null));
      expect(webhooks.create).toHaveBeenCalledWith(dto, undefined);
    });
  });
});
