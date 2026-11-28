import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { SriService } from './sri.service';
import { SriRepositoryService } from './services/sri-repository.service';
import { SriController } from './sri.controller';
import { TenantContext } from '../../common/tenant/tenant-context';
import { UserRole } from '../auth/dto/auth.dto';

const CLAVE = '0702202601092438363100110010010000000161245294013';

describe('SriService — multitenant', () => {
  let repository: Record<string, jest.Mock>;
  let soap: Record<string, jest.Mock>;
  let events: { emit: jest.Mock };
  let db: { query: jest.Mock };
  let queue: { add: jest.Mock };
  let documentos: Record<string, any>;
  let asincrono: boolean;
  let service: SriService;

  const comprobante = (extra: Record<string, unknown> = {}) => ({
    id: 'comp-1',
    tenant_id: 'tenant-1',
    emisor_id: 'emisor-1',
    punto_emision_id: 'punto-1',
    tipo_comprobante: '04',
    ambiente: '1',
    secuencial: '000000001',
    clave_acceso: CLAVE,
    estado: 'PENDIENTE',
    fecha_emision: new Date().toISOString().slice(0, 10),
    receptor_identificacion: '1710034065',
    tipo_sistema_externo: 'PATIENT_PAYMENT',
    id_referencia_externa: 'pago-1',
    ...extra,
  });

  const asTenant = <T>(fn: () => Promise<T>) =>
    TenantContext.run({ kind: 'tenant', tenantId: 'tenant-1' }, fn);

  beforeEach(() => {
    repository = {
      findComprobantes: jest.fn().mockResolvedValue({ data: [], total: 0 }),
      findComprobanteByClaveAcceso: jest.fn().mockResolvedValue(comprobante()),
      findXmlByComprobanteId: jest
        .fn()
        .mockResolvedValue({ xml_firmado_path: 'a.xml' }),
      updateComprobante: jest.fn(),
      updateComprobanteByClaveAcceso: jest
        .fn()
        .mockResolvedValue(comprobante()),
      existeSecuencialVigente: jest.fn().mockResolvedValue(false),
      findComprobantesPorReferencia: jest.fn().mockResolvedValue([]),
      saveXml: jest.fn(),
    };
    soap = {
      enviarYAutorizar: jest.fn().mockResolvedValue({
        success: true,
        estado: 'AUTORIZADO',
        mensajes: [],
        numeroAutorizacion: CLAVE,
      }),
      autorizarComprobante: jest.fn(),
    };
    events = { emit: jest.fn() };
    db = { query: jest.fn().mockResolvedValue({ rows: [] }) };
    queue = { add: jest.fn().mockResolvedValue({ id: 'job-1' }) };
    asincrono = false;
    documentos = {
      factura: { emitirFactura: jest.fn() },
      nc: { emitirNotaCredito: jest.fn() },
      nd: { emitirNotaDebito: jest.fn() },
      ret: { emitirRetencion: jest.fn() },
      gr: { emitirGuiaRemision: jest.fn() },
    };
    service = new SriService(
      soap as any,
      repository as any,
      { readXml: jest.fn().mockReturnValue('<x/>'), saveXml: jest.fn() } as any,
      documentos.factura,
      documentos.nc,
      documentos.nd,
      documentos.ret,
      documentos.gr,
      events as any,
      {
        get: (key: string, def?: unknown) => {
          if (key === 'SRI_EMISION_ASYNC') return String(asincrono);
          if (key === 'SRI_REQUEST_DELAY_MS') return 0;
          return def;
        },
      } as any,
      {} as any,
      db as any,
      queue as any,
    );
  });

  describe.each([
    ['emitirFactura', 'factura', 'FACTURA'],
    ['emitirNotaCredito', 'nc', 'NOTA_CREDITO'],
    ['emitirNotaDebito', 'nd', 'NOTA_DEBITO'],
    ['emitirRetencion', 'ret', 'RETENCION'],
    ['emitirGuiaRemision', 'gr', 'GUIA_REMISION'],
  ])('%s', (metodo, servicio, tipo) => {
    const opciones = {
      referencia: { tipo: 'PAGO', id: '1' },
      idempotencia: { clave: 'clave-0001' },
    };

    it('síncrono: pasa las opciones al servicio del documento', async () => {
      await (service as any)[metodo]({}, opciones);
      expect(documentos[servicio][metodo]).toHaveBeenCalledWith({}, opciones);
    });

    it('asíncrono: el job lleva tenant, referencia e idempotencia', async () => {
      asincrono = true;
      await asTenant(() => (service as any)[metodo]({ x: 1 }, opciones));

      expect(queue.add).toHaveBeenCalledWith('emision', {
        tipo,
        dto: { x: 1 },
        scope: { kind: 'tenant', tenantId: 'tenant-1' },
        referencia: opciones.referencia,
        idempotencia: opciones.idempotencia,
      });
      expect(documentos[servicio][metodo]).not.toHaveBeenCalled();
    });

    it('asíncrono sin contexto: no encola', async () => {
      asincrono = true;
      await expect((service as any)[metodo]({})).rejects.toThrow(
        ForbiddenException,
      );
      expect(queue.add).not.toHaveBeenCalled();
    });
  });

  describe('listado', () => {
    it('expone tenant y referencia externa', async () => {
      repository.findComprobantes.mockResolvedValue({
        data: [{ ...comprobante(), total: '1' }],
        total: 1,
      });
      const result = await service.listarComprobantes({});
      expect(result.data[0]).toMatchObject({
        tenantId: 'tenant-1',
        referencia: { tipo: 'PATIENT_PAYMENT', id: 'pago-1' },
      });
    });
  });

  describe('anulación', () => {
    it('el evento lleva tenant, emisor y referencia', async () => {
      await service.anularComprobante(CLAVE);
      expect(events.emit).toHaveBeenCalledWith(
        'comprobante.anulado',
        expect.objectContaining({
          tenantId: 'tenant-1',
          emisorId: 'emisor-1',
          referencia: { tipo: 'PATIENT_PAYMENT', id: 'pago-1' },
        }),
      );
    });

    it('un comprobante ajeno (invisible) no se modifica', async () => {
      repository.findComprobanteByClaveAcceso.mockResolvedValue(null);
      await expect(service.anularComprobante(CLAVE)).rejects.toThrow(
        'no encontrado',
      );
      expect(repository.updateComprobante).not.toHaveBeenCalled();
    });
  });

  describe('reintento', () => {
    it('anuncia la autorización al tenant dueño', async () => {
      await service.reintentarComprobante(CLAVE);
      expect(events.emit).toHaveBeenCalledWith(
        'comprobante.autorizado',
        expect.objectContaining({
          tenantId: 'tenant-1',
          emisorId: 'emisor-1',
        }),
      );
    });

    it('anuncia también un rechazo', async () => {
      soap.enviarYAutorizar.mockResolvedValue({
        success: false,
        estado: 'DEVUELTA',
        mensajes: [],
      });
      await service.reintentarComprobante(CLAVE);
      expect(events.emit).toHaveBeenCalledWith(
        'comprobante.rechazado',
        expect.objectContaining({ tenantId: 'tenant-1' }),
      );
    });

    it('un resultado en proceso no emite eventos', async () => {
      soap.enviarYAutorizar.mockResolvedValue({
        success: false,
        estado: 'EN PROCESO',
        mensajes: [],
      });
      await service.reintentarComprobante(CLAVE);
      expect(events.emit).not.toHaveBeenCalled();
    });

    describe('de un comprobante rechazado', () => {
      beforeEach(() =>
        repository.findComprobanteByClaveAcceso.mockResolvedValue(
          comprobante({ estado: 'DEVUELTA' }),
        ),
      );

      it('no reenvía si otro comprobante ocupó el número', async () => {
        repository.existeSecuencialVigente.mockResolvedValue(true);
        await expect(service.reintentarComprobante(CLAVE)).rejects.toThrow(
          'secuencial',
        );
        expect(soap.enviarYAutorizar).not.toHaveBeenCalled();
        expect(repository.existeSecuencialVigente).toHaveBeenCalledWith(
          expect.objectContaining({ excluirId: 'comp-1' }),
        );
      });

      it('no reenvía si el origen ya se facturó de nuevo', async () => {
        repository.findComprobantesPorReferencia.mockResolvedValue([
          comprobante({ id: 'comp-2', estado: 'AUTORIZADO' }),
        ]);
        await expect(service.reintentarComprobante(CLAVE)).rejects.toThrow(
          'mismo origen',
        );
        expect(soap.enviarYAutorizar).not.toHaveBeenCalled();
      });

      it.each([
        ['otro rechazado', { id: 'comp-2', estado: 'DEVUELTA' }],
        ['otro tipo de documento', { id: 'comp-2', tipo_comprobante: '01' }],
        ['él mismo', {}],
      ])('sí reenvía cuando en el origen solo hay %s', async (_n, extra) => {
        repository.findComprobantesPorReferencia.mockResolvedValue([
          comprobante(extra),
        ]);
        await service.reintentarComprobante(CLAVE);
        expect(soap.enviarYAutorizar).toHaveBeenCalled();
      });
    });
  });

  describe('sincronización', () => {
    it('se limita al RUC solicitado (antes sincronizaba a todos)', async () => {
      await service.sincronizarConSri({ rucEmisor: '0924383631001' });
      expect(repository.findComprobantes).toHaveBeenCalledWith(
        expect.objectContaining({ rucEmisor: '0924383631001' }),
      );
    });

    it('los eventos llevan el tenant de cada comprobante', async () => {
      repository.findComprobantes.mockResolvedValue({
        data: [comprobante()],
        total: 1,
      });
      soap.autorizarComprobante.mockResolvedValue({
        autorizaciones: { autorizacion: { estado: 'AUTORIZADO' } },
      });

      await service.sincronizarConSri({});

      expect(events.emit).toHaveBeenCalledWith(
        'comprobante.autorizado',
        expect.objectContaining({
          tenantId: 'tenant-1',
          emisorId: 'emisor-1',
          referencia: { tipo: 'PATIENT_PAYMENT', id: 'pago-1' },
        }),
      );
    });
  });

  describe('solicitudes de anulación', () => {
    const SOLICITUD = '9d3f1c1e-0000-4000-8000-000000000001';
    const pendiente = {
      id: SOLICITUD,
      estado: 'PENDIENTE',
      comprobante_clave_acceso: CLAVE,
      tipo_comprobante: '04',
      creado_at: new Date().toISOString(),
    };

    it.each([
      ['consultar', () => service.consultarSolicitudAnulacion(SOLICITUD)],
      [
        'responder',
        () => service.responderSolicitudAnulacion(SOLICITUD, 'ACEPTADA'),
      ],
    ])('%s filtra por el tenant', async (_n, run) => {
      db.query.mockResolvedValueOnce({ rows: [pendiente] });
      await asTenant<unknown>(run);

      const [sql, values] = db.query.mock.calls[0];
      expect(sql).toContain('c.tenant_id = $2');
      expect(values).toEqual([SOLICITUD, 'tenant-1']);
    });

    it('la solicitud de otro tenant no se puede responder', async () => {
      await expect(
        asTenant(() =>
          service.responderSolicitudAnulacion(SOLICITUD, 'ACEPTADA'),
        ),
      ).rejects.toThrow('no encontrada');
      expect(repository.updateComprobanteByClaveAcceso).not.toHaveBeenCalled();
      expect(db.query).toHaveBeenCalledTimes(1);
    });

    it('sin contexto no responde nada', async () => {
      await expect(
        service.responderSolicitudAnulacion(SOLICITUD, 'ACEPTADA'),
      ).rejects.toThrow(ForbiddenException);
      expect(db.query).not.toHaveBeenCalled();
    });

    it('al aceptar anuncia la anulación al tenant dueño', async () => {
      db.query.mockResolvedValueOnce({ rows: [pendiente] });
      await asTenant(() =>
        service.responderSolicitudAnulacion(SOLICITUD, 'ACEPTADA'),
      );
      expect(events.emit).toHaveBeenCalledWith(
        'comprobante.anulado',
        expect.objectContaining({ tenantId: 'tenant-1' }),
      );
    });
  });

  it('el repositorio define qué estados liberan un número', () => {
    expect(SriRepositoryService.ESTADOS_LIBERADOS).toContain('ANULADO');
    expect(SriRepositoryService.ESTADOS_LIBERADOS).not.toContain('PENDIENTE');
  });
});

describe('SriController — validación de acceso', () => {
  const emisores = { validateRucAccess: jest.fn(), findByTenantId: jest.fn() };
  const sri = { verificarEnSri: jest.fn(), sincronizarConSri: jest.fn() };
  const controller = new SriController(
    sri as any,
    emisores as any,
    {} as any,
    {} as any,
  );
  const user = {
    sub: 'u',
    email: 'a@b.ec',
    rol: UserRole.ADMIN,
    tenantId: 't',
  };

  beforeEach(() => jest.clearAllMocks());

  it.each(['abc', '1'.repeat(48), '1'.repeat(50), 'x'.repeat(49)])(
    'clave de acceso mal formada (%s) → 400 sin tocar datos',
    async (clave) => {
      await expect(controller.verificarEnSri(clave, user)).rejects.toThrow(
        BadRequestException,
      );
      expect(emisores.validateRucAccess).not.toHaveBeenCalled();
      expect(sri.verificarEnSri).not.toHaveBeenCalled();
    },
  );

  it('valida el RUC contenido en la clave', async () => {
    await controller.verificarEnSri(CLAVE, user);
    expect(emisores.validateRucAccess).toHaveBeenCalledWith(
      '0924383631001',
      user,
    );
  });

  it('un usuario de tenant no sincroniza sin indicar su RUC', async () => {
    await expect(controller.sincronizar({}, user)).rejects.toThrow(
      ForbiddenException,
    );
    expect(sri.sincronizarConSri).not.toHaveBeenCalled();
  });

  it('un RUC ajeno no se sincroniza', async () => {
    emisores.validateRucAccess.mockRejectedValueOnce(new ForbiddenException());
    await expect(
      controller.sincronizar({ rucEmisor: '1790000000001' }, user),
    ).rejects.toThrow(ForbiddenException);
    expect(sri.sincronizarConSri).not.toHaveBeenCalled();
  });
});
