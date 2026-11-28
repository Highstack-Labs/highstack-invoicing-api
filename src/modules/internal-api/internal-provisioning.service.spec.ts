import { ConflictException, NotFoundException } from '@nestjs/common';
import {
  CLINIC_WEBHOOK_EVENTS,
  InternalProvisioningService,
} from './internal-provisioning.service';
import { TenantContext, TenantScope } from '../../common/tenant/tenant-context';
import { EmisorAmbiente } from '../emisores/dto';

const TENANT = 'tenant-1';
const RUC = '0924383631001';

describe('InternalProvisioningService', () => {
  let db: { queryOne: jest.Mock };
  let emisores: Record<string, jest.Mock>;
  let puntos: Record<string, jest.Mock>;
  let certificados: { vincular: jest.Mock };
  let webhooks: Record<string, jest.Mock>;
  let service: InternalProvisioningService;

  const propio = {
    id: 'emisor-1',
    ruc: RUC,
    tenantId: TENANT,
    direccionMatriz: 'Matriz',
  };
  const ajeno = { ...propio, id: 'emisor-2', tenantId: 'tenant-2' };

  beforeEach(() => {
    db = { queryOne: jest.fn() };
    emisores = {
      findByRuc: jest.fn().mockResolvedValue(propio),
      findByTenantId: jest.fn(),
      create: jest.fn().mockResolvedValue(propio),
      update: jest.fn().mockResolvedValue(propio),
    };
    puntos = {
      findAll: jest.fn().mockResolvedValue([]),
      findOne: jest.fn(),
      create: jest.fn().mockResolvedValue({ id: 'punto-1', secuenciales: {} }),
      update: jest.fn(),
      updateSecuencial: jest.fn(),
    };
    certificados = {
      vincular: jest.fn().mockResolvedValue({
        fileName: 'a.p12',
        validation: { subject: { commonName: 'X' } },
      }),
    };
    webhooks = {
      findAllByTenant: jest.fn().mockResolvedValue([]),
      create: jest.fn().mockResolvedValue({ secreto: 'whsec_nuevo' }),
      update: jest.fn().mockResolvedValue({ secreto: 'whsec_***' }),
      regenerateSecret: jest
        .fn()
        .mockResolvedValue({ secreto: 'whsec_regenerado' }),
    };
    service = new InternalProvisioningService(
      db as any,
      { get: (_k: string, d: unknown) => d } as any,
      emisores as any,
      puntos as any,
      certificados as any,
      webhooks as any,
    );
  });

  describe('tenant', () => {
    it('usa el id de la clínica y no cambia el estado al repetir', async () => {
      db.queryOne.mockResolvedValue({ id: TENANT });

      await service.upsertTenant(TENANT, 'Clínica');

      const [sql, values] = db.queryOne.mock.calls[0];
      expect(values).toEqual([TENANT, 'Clínica', 'BASICO']);
      expect(sql).toContain('ON CONFLICT (id) DO UPDATE SET nombre');
      expect(sql.split('DO UPDATE')[1].split('RETURNING')[0]).not.toContain(
        'estado',
      );
    });

    it('tenant inexistente → 404', async () => {
      db.queryOne.mockResolvedValue(null);
      await expect(service.getTenant(TENANT)).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  describe('acceso a un emisor', () => {
    it.each([
      ['ajeno', ajeno],
      ['inexistente', null],
    ])('un emisor %s responde 404', async (_n, encontrado) => {
      emisores.findByRuc.mockResolvedValue(encontrado);
      await expect(service.requerirEmisor(TENANT, RUC)).rejects.toThrow(
        NotFoundException,
      );
    });

    it.each([
      [
        'subir certificado',
        () => service.subirCertificado(TENANT, RUC, Buffer.from('x'), 'p'),
      ],
      ['listar puntos', () => service.listarPuntos(TENANT, RUC)],
      [
        'configurar puntos',
        () =>
          service.upsertPunto(TENANT, RUC, {
            establecimiento: '001',
            puntoEmision: '001',
          }),
      ],
    ])('%s sobre un emisor ajeno no hace nada', async (_n, run) => {
      emisores.findByRuc.mockResolvedValue(ajeno);

      await expect(run()).rejects.toThrow(NotFoundException);

      expect(certificados.vincular).not.toHaveBeenCalled();
      expect(puntos.findAll).not.toHaveBeenCalled();
      expect(puntos.create).not.toHaveBeenCalled();
    });
  });

  describe('upsertEmisor', () => {
    const dto = {
      razonSocial: 'Clínica',
      direccionMatriz: 'Quito',
      ambiente: EmisorAmbiente.PRUEBAS,
    };

    it('busca el RUC en toda la plataforma', async () => {
      let scope: TenantScope | undefined;
      emisores.findByRuc.mockImplementation(async () => {
        scope = TenantContext.get();
        return null;
      });
      await TenantContext.run({ kind: 'tenant', tenantId: TENANT }, () =>
        service.upsertEmisor(TENANT, RUC, dto),
      );
      expect(scope).toEqual({ kind: 'system' });
    });

    it('crea en el tenant del token', async () => {
      emisores.findByRuc.mockResolvedValue(null);
      await service.upsertEmisor(TENANT, RUC, dto);
      expect(emisores.create).toHaveBeenCalledWith({
        ...dto,
        ruc: RUC,
        tenantId: TENANT,
      });
    });

    it('actualiza y reactiva el propio', async () => {
      await service.upsertEmisor(TENANT, RUC, dto);
      expect(emisores.update).toHaveBeenCalledWith('emisor-1', {
        ...dto,
        estado: 'ACTIVO',
      });
      expect(emisores.create).not.toHaveBeenCalled();
    });

    it('un RUC de otra clínica → 409 sin tocarlo', async () => {
      emisores.findByRuc.mockResolvedValue(ajeno);
      await expect(service.upsertEmisor(TENANT, RUC, dto)).rejects.toThrow(
        ConflictException,
      );
      expect(emisores.update).not.toHaveBeenCalled();
      expect(emisores.create).not.toHaveBeenCalled();
    });
  });

  describe('certificado', () => {
    it('vincula al emisor propio y no devuelve la contraseña', async () => {
      const result = await service.subirCertificado(
        TENANT,
        RUC,
        Buffer.from('x'),
        'secreta',
      );
      expect(certificados.vincular).toHaveBeenCalledWith(
        propio,
        expect.any(Buffer),
        'secreta',
      );
      expect(JSON.stringify(result)).not.toContain('secreta');
    });
  });

  describe('puntos de emisión', () => {
    const dto = { establecimiento: '001', puntoEmision: '002' };

    it('crea con la dirección matriz por defecto', async () => {
      await service.upsertPunto(TENANT, RUC, dto);
      expect(puntos.create).toHaveBeenCalledWith('emisor-1', {
        ...dto,
        direccionEstablecimiento: 'Matriz',
        descripcion: undefined,
      });
    });

    it('si ya existe lo actualiza y reactiva', async () => {
      puntos.findAll.mockResolvedValue([{ id: 'p', ...dto }]);
      puntos.update.mockResolvedValue({ id: 'p', secuenciales: {} });

      await service.upsertPunto(TENANT, RUC, dto);

      expect(puntos.update).toHaveBeenCalledWith(
        'emisor-1',
        'p',
        expect.objectContaining({ estado: 'ACTIVO' }),
      );
      expect(puntos.create).not.toHaveBeenCalled();
    });

    it('fija los secuenciales iniciales al migrar de otro sistema', async () => {
      await service.upsertPunto(TENANT, RUC, {
        ...dto,
        secuencialInicial: { factura: 1500, notaCredito: 20 },
      });
      expect(puntos.updateSecuencial.mock.calls).toEqual([
        ['emisor-1', 'punto-1', '01', { ultimoSecuencial: 1500 }],
        ['emisor-1', 'punto-1', '04', { ultimoSecuencial: 20 }],
      ]);
      expect(puntos.findOne).toHaveBeenCalled();
    });

    it.each([5, 100])(
      'nunca retrocede un contador (nuevo=%i, actual=100)',
      async (factura) => {
        puntos.create.mockResolvedValue({
          id: 'punto-1',
          secuenciales: { '01': 100 },
        });
        await service.upsertPunto(TENANT, RUC, {
          ...dto,
          secuencialInicial: { factura },
        });
        expect(puntos.updateSecuencial).not.toHaveBeenCalled();
      },
    );
  });

  describe('webhook', () => {
    const url = 'https://clinica.ec/hook';

    it('lo crea con los eventos por defecto y devuelve el secreto', async () => {
      await expect(service.upsertWebhook(TENANT, { url })).resolves.toEqual({
        secreto: 'whsec_nuevo',
      });
      expect(webhooks.create).toHaveBeenCalledWith(
        { nombre: 'sistema-clinico', url, eventos: CLINIC_WEBHOOK_EVENTS },
        TENANT,
      );
      expect(webhooks.findAllByTenant).toHaveBeenCalledWith(TENANT);
    });

    it('actualiza el existente sin revelar el secreto', async () => {
      webhooks.findAllByTenant.mockResolvedValue([
        { id: 'w', nombre: 'sistema-clinico' },
      ]);
      await expect(service.upsertWebhook(TENANT, { url })).resolves.toEqual({
        secreto: 'whsec_***',
      });
      expect(webhooks.create).not.toHaveBeenCalled();
      expect(webhooks.regenerateSecret).not.toHaveBeenCalled();
    });

    it('regenera el secreto si se pide', async () => {
      webhooks.findAllByTenant.mockResolvedValue([
        { id: 'w', nombre: 'sistema-clinico' },
      ]);
      await expect(
        service.upsertWebhook(TENANT, { url, regenerarSecreto: true }),
      ).resolves.toEqual({ secreto: 'whsec_regenerado' });
    });

    it('no toca otros webhooks del tenant', async () => {
      webhooks.findAllByTenant.mockResolvedValue([{ id: 'w', nombre: 'erp' }]);
      await service.upsertWebhook(TENANT, { url });
      expect(webhooks.update).not.toHaveBeenCalled();
      expect(webhooks.create).toHaveBeenCalled();
    });
  });
});
