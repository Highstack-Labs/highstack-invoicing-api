import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { InternalBillingService } from './internal-billing.service';
import type { InternalFacturaDto } from './dto/internal.dto';

const TENANT = 'tenant-1';
const CLAVE = '3'.repeat(49);
const IDEM = 'pago-0001-intento';

describe('InternalBillingService', () => {
  let idempotency: Record<string, jest.Mock>;
  let emisores: { findByTenantId: jest.Mock };
  let puntos: { findAll: jest.Mock };
  let sri: Record<string, jest.Mock>;
  let repository: Record<string, jest.Mock>;
  let ride: { generarRide: jest.Mock };
  let service: InternalBillingService;

  const emisor = (extra: Record<string, unknown> = {}) => ({
    id: 'emisor-1',
    ruc: '0924383631001',
    razonSocial: 'Clínica Sana',
    nombreComercial: '',
    direccionMatriz: 'Quito',
    obligadoContabilidad: false,
    contribuyenteRimpe: false,
    ambiente: '1',
    tenantId: TENANT,
    ...extra,
  });
  const punto = (extra: Record<string, unknown> = {}) => ({
    id: 'punto-1',
    establecimiento: '001',
    puntoEmision: '001',
    direccion: 'Sucursal Norte',
    estado: 'ACTIVO',
    ...extra,
  });
  const body = (extra: Partial<InternalFacturaDto> = {}): InternalFacturaDto =>
    ({
      referencia: { tipo: 'PATIENT_PAYMENT', id: 'pago-1' },
      fechaEmision: '26/11/2026',
      comprador: {
        tipoIdentificacion: '05',
        identificacion: '1710034065',
        razonSocial: 'Paciente',
      },
      detalles: [{ descripcion: 'Consulta' }],
      pagos: [{ formaPago: '01', total: 30 }],
      ...extra,
    }) as any;

  const emitir = (b = body(), clave: string | undefined = IDEM) =>
    service.emitirFactura(TENANT, clave, b);

  /** Emisión que llega a enviar al SRI antes de resolver. */
  const enviaY = (final: () => unknown) =>
    sri.emitirFactura.mockImplementation(async (_dto, opciones) => {
      await opciones.antesDeEnviar(CLAVE);
      return final();
    });

  beforeEach(() => {
    idempotency = {
      reservar: jest.fn().mockResolvedValue({ tipo: 'nueva' }),
      marcarEnvio: jest.fn(),
      completar: jest.fn(),
      fallar: jest.fn(),
    };
    emisores = { findByTenantId: jest.fn().mockResolvedValue([emisor()]) };
    puntos = { findAll: jest.fn().mockResolvedValue([punto()]) };
    sri = {
      emitirFactura: jest
        .fn()
        .mockResolvedValue({ success: true, estado: 'AUTORIZADO' }),
      emitirNotaCredito: jest.fn().mockResolvedValue({ success: true }),
      obtenerComprobante: jest.fn(),
      obtenerXmlAutorizado: jest.fn(),
      listarComprobantes: jest.fn(),
      reintentarComprobante: jest.fn(),
      anularComprobante: jest.fn(),
      sincronizarConSri: jest.fn(),
    };
    repository = {
      findComprobanteByClaveAcceso: jest.fn().mockResolvedValue(null),
      findComprobantesPorReferencia: jest.fn().mockResolvedValue([]),
    };
    ride = { generarRide: jest.fn() };
    service = new InternalBillingService(
      idempotency as any,
      emisores as any,
      puntos as any,
      sri as any,
      repository as any,
      ride as any,
    );
  });

  describe('cabecera Idempotency-Key', () => {
    it.each([undefined, '', 'corta', 'x'.repeat(129), 'con espacios 123'])(
      'rechaza %p sin reservar ni emitir',
      async (clave) => {
        await expect(
          service.emitirFactura(TENANT, clave, body()),
        ).rejects.toThrow(BadRequestException);
        expect(idempotency.reservar).not.toHaveBeenCalled();
        expect(sri.emitirFactura).not.toHaveBeenCalled();
      },
    );

    it('reserva con tenant, operación, cuerpo y referencia', async () => {
      const peticion = body();
      await emitir(peticion);
      expect(idempotency.reservar).toHaveBeenCalledWith({
        tenantId: TENANT,
        clave: IDEM,
        operacion: '01',
        payload: peticion,
        referencia: '01:PATIENT_PAYMENT:pago-1',
      });
    });

    it('la nota de crédito usa su propio espacio de referencias', async () => {
      await service.emitirNotaCredito(TENANT, IDEM, body() as any);
      expect(idempotency.reservar.mock.calls[0][0]).toMatchObject({
        operacion: '04',
        referencia: '04:PATIENT_PAYMENT:pago-1',
      });
    });
  });

  describe('armado del comprobante', () => {
    const enviado = () => sri.emitirFactura.mock.calls[0][0];

    it('toma el emisor, el punto y el ambiente de la configuración del tenant', async () => {
      await emitir();

      expect(emisores.findByTenantId).toHaveBeenCalledWith(TENANT);
      expect(enviado().ambiente).toBe('1');
      expect(enviado().emisor).toEqual({
        ruc: '0924383631001',
        razonSocial: 'Clínica Sana',
        nombreComercial: undefined,
        dirMatriz: 'Quito',
        dirEstablecimiento: 'Sucursal Norte',
        establecimiento: '001',
        puntoEmision: '001',
        obligadoContabilidad: 'NO',
        contribuyenteEspecial: undefined,
        agenteRetencion: undefined,
        contribuyenteRimpe: undefined,
      });
    });

    it('ignora cualquier emisor, ambiente o secuencial enviado por el cliente', async () => {
      await emitir(
        body({
          emisor: { ruc: '1790000000001' },
          ambiente: '2',
          secuencial: '1',
        } as any),
      );
      expect(enviado().emisor.ruc).toBe('0924383631001');
      expect(enviado().ambiente).toBe('1');
      expect(enviado().secuencial).toBeUndefined();
    });

    it.each([
      ['2', '2'],
      ['produccion', '2'],
      ['pruebas', '1'],
    ])('ambiente del emisor %s → %s', async (ambiente, esperado) => {
      emisores.findByTenantId.mockResolvedValue([emisor({ ambiente })]);
      await emitir();
      expect(enviado().ambiente).toBe(esperado);
    });

    it('un ambiente desconocido no se asume como pruebas', async () => {
      emisores.findByTenantId.mockResolvedValue([emisor({ ambiente: '9' })]);
      await expect(emitir()).rejects.toThrow('ambiente SRI no válido');
      expect(sri.emitirFactura).not.toHaveBeenCalled();
    });

    it('traduce las banderas tributarias', async () => {
      emisores.findByTenantId.mockResolvedValue([
        emisor({ obligadoContabilidad: true, contribuyenteRimpe: true }),
      ]);
      await emitir();
      expect(enviado().emisor).toMatchObject({
        obligadoContabilidad: 'SI',
        contribuyenteRimpe: 'CONTRIBUYENTE RÉGIMEN RIMPE',
      });
    });

    it('trabaja sobre una copia del comprador', async () => {
      const peticion = body();
      sri.emitirFactura.mockImplementation(async (dto) => {
        dto.comprador.razonSocial = 'cambiado';
        return {};
      });
      await emitir(peticion);
      expect(peticion.comprador.razonSocial).toBe('Paciente');
    });

    it('pasa los datos propios de la nota de crédito', async () => {
      await service.emitirNotaCredito(
        TENANT,
        IDEM,
        body({
          codDocModificado: '01',
          numDocModificado: '001-001-000000009',
          fechaEmisionDocSustento: '01/11/2026',
          motivo: 'Anulación',
        } as any) as any,
      );
      expect(sri.emitirNotaCredito.mock.calls[0][0]).toMatchObject({
        numDocModificado: '001-001-000000009',
        motivo: 'Anulación',
      });
    });
  });

  describe('selección de emisor y punto', () => {
    const rechaza = async (mensaje: string, peticion = body()) => {
      await expect(emitir(peticion)).rejects.toThrow(mensaje);
      expect(sri.emitirFactura).not.toHaveBeenCalled();
      // El error ocurre antes de enviar: la clave se libera
      expect(idempotency.fallar).toHaveBeenCalledWith(TENANT, IDEM);
    };

    it('sin emisor configurado', async () => {
      emisores.findByTenantId.mockResolvedValue([]);
      await rechaza('no tiene un emisor configurado');
    });

    it('varios emisores sin indicar cuál', async () => {
      emisores.findByTenantId.mockResolvedValue([
        emisor(),
        emisor({ ruc: '1790016919001' }),
      ]);
      await rechaza('indique rucEmisor');
    });

    it('elige el indicado entre varios', async () => {
      emisores.findByTenantId.mockResolvedValue([
        emisor(),
        emisor({ id: 'emisor-2', ruc: '1790016919001' }),
      ]);
      await emitir(body({ rucEmisor: '1790016919001' }));
      expect(puntos.findAll).toHaveBeenCalledWith('emisor-2');
    });

    it('un RUC de otra clínica no existe para esta', async () => {
      await expect(
        emitir(body({ rucEmisor: '1790000000001' })),
      ).rejects.toThrow(NotFoundException);
      expect(sri.emitirFactura).not.toHaveBeenCalled();
    });

    it('sin puntos activos', async () => {
      puntos.findAll.mockResolvedValue([punto({ estado: 'INACTIVO' })]);
      await rechaza('No hay un punto de emisión activo');
    });

    it('varios puntos sin indicar cuál', async () => {
      puntos.findAll.mockResolvedValue([
        punto(),
        punto({ id: 'p2', puntoEmision: '002' }),
      ]);
      await rechaza('Hay varios puntos de emisión');
    });

    it('elige el punto indicado', async () => {
      puntos.findAll.mockResolvedValue([
        punto(),
        punto({ id: 'p2', puntoEmision: '002' }),
      ]);
      await emitir(body({ puntoEmision: '002' }));
      expect(sri.emitirFactura.mock.calls[0][0].emisor.puntoEmision).toBe(
        '002',
      );
    });

    it('un punto inexistente no se sustituye por otro', async () => {
      await rechaza(
        'No hay un punto de emisión activo',
        body({ establecimiento: '009' }),
      );
    });
  });

  describe('una sola emisión por origen', () => {
    it('rechaza si ya hay un comprobante vigente para la referencia', async () => {
      repository.findComprobantesPorReferencia.mockResolvedValue([
        { tipo_comprobante: '01', estado: 'AUTORIZADO', clave_acceso: CLAVE },
      ]);

      const error = await emitir().catch((e) => e);

      expect(error).toBeInstanceOf(ConflictException);
      expect(error.getResponse()).toMatchObject({ claveAcceso: CLAVE });
      expect(sri.emitirFactura).not.toHaveBeenCalled();
      expect(idempotency.fallar).toHaveBeenCalled();
    });

    it.each([
      ['rechazado', { tipo_comprobante: '01', estado: 'DEVUELTA' }],
      ['anulado', { tipo_comprobante: '01', estado: 'ANULADO' }],
      ['de otro tipo', { tipo_comprobante: '04', estado: 'AUTORIZADO' }],
    ])('permite emitir si el anterior está %s', async (_n, previo) => {
      repository.findComprobantesPorReferencia.mockResolvedValue([previo]);
      await expect(emitir()).resolves.toMatchObject({ situacion: 'creado' });
    });

    it('un conflicto de reserva no emite ni libera la clave ajena', async () => {
      idempotency.reservar.mockRejectedValue(new ConflictException());
      await expect(emitir()).rejects.toThrow(ConflictException);
      expect(sri.emitirFactura).not.toHaveBeenCalled();
      expect(idempotency.fallar).not.toHaveBeenCalled();
    });
  });

  describe('resultado', () => {
    it('creado: guarda la respuesta', async () => {
      const respuesta = { success: true, estado: 'AUTORIZADO' };
      enviaY(() => respuesta);

      await expect(emitir()).resolves.toEqual({
        situacion: 'creado',
        resultado: respuesta,
      });
      expect(idempotency.marcarEnvio).toHaveBeenCalledWith(TENANT, IDEM, CLAVE);
      expect(idempotency.completar).toHaveBeenCalledWith(
        TENANT,
        IDEM,
        respuesta,
        { soloSiEnProceso: false },
      );
    });

    it('envía la referencia y la clave de idempotencia al emisor', async () => {
      await emitir();
      expect(sri.emitirFactura.mock.calls[0][1]).toMatchObject({
        referencia: { tipo: 'PATIENT_PAYMENT', id: 'pago-1' },
        idempotencia: { clave: IDEM },
      });
    });

    it('encolado: queda pendiente sin pisar al worker', async () => {
      sri.emitirFactura.mockResolvedValue({ jobId: '7', estado: 'EN_COLA' });

      await expect(emitir()).resolves.toMatchObject({ situacion: 'pendiente' });
      expect(idempotency.completar.mock.calls[0][3]).toEqual({
        soloSiEnProceso: true,
      });
    });

    it('error antes de enviar: se propaga y libera la clave', async () => {
      sri.emitirFactura.mockRejectedValue(new Error('certificado'));
      await expect(emitir()).rejects.toThrow('certificado');
      expect(idempotency.fallar).toHaveBeenCalledWith(TENANT, IDEM);
    });

    it('sin respuesta del SRI: pendiente con la clave de acceso', async () => {
      enviaY(() => {
        throw new Error('SRI timeout');
      });
      repository.findComprobanteByClaveAcceso.mockResolvedValue({
        estado: 'PENDIENTE',
      });

      await expect(emitir()).resolves.toMatchObject({
        situacion: 'pendiente',
        resultado: { claveAcceso: CLAVE, estado: 'PENDIENTE', success: false },
      });
      expect(idempotency.fallar).toHaveBeenCalled();
      expect(idempotency.completar).not.toHaveBeenCalled();
    });

    it('enviado pero no registrado: INCIERTO, nunca un error que invite a reemitir', async () => {
      enviaY(() => {
        throw new Error('BD');
      });
      await expect(emitir()).resolves.toMatchObject({
        situacion: 'pendiente',
        resultado: { claveAcceso: CLAVE, estado: 'INCIERTO' },
      });
    });

    it('si no puede guardar la respuesta, la emisión sigue siendo válida', async () => {
      idempotency.completar.mockRejectedValue(new Error('BD'));
      await expect(emitir()).resolves.toMatchObject({ situacion: 'creado' });
    });
  });

  describe('repetición', () => {
    it('devuelve el estado actual sin volver a emitir', async () => {
      idempotency.reservar.mockResolvedValue({
        tipo: 'repetida',
        estado: 'COMPLETADO',
        claveAcceso: CLAVE,
        respuesta: { estado: 'PENDIENTE' },
      });
      repository.findComprobanteByClaveAcceso.mockResolvedValue({
        estado: 'AUTORIZADO',
        numero_autorizacion: CLAVE,
      });

      await expect(emitir()).resolves.toMatchObject({
        situacion: 'repetido',
        resultado: { estado: 'AUTORIZADO', success: true },
      });
      expect(sri.emitirFactura).not.toHaveBeenCalled();
      expect(emisores.findByTenantId).not.toHaveBeenCalled();
    });

    it('sin comprobante registrado devuelve la respuesta guardada', async () => {
      idempotency.reservar.mockResolvedValue({
        tipo: 'repetida',
        estado: 'COMPLETADO',
        claveAcceso: null,
        respuesta: { jobId: '7', estado: 'EN_COLA' },
      });
      await expect(emitir()).resolves.toMatchObject({
        resultado: { jobId: '7' },
      });
    });

    it('INCIERTO sin datos informa el estado', async () => {
      idempotency.reservar.mockResolvedValue({
        tipo: 'repetida',
        estado: 'INCIERTO',
        claveAcceso: CLAVE,
        respuesta: null,
      });
      await expect(emitir()).resolves.toMatchObject({
        resultado: { estado: 'INCIERTO', claveAcceso: CLAVE },
      });
    });
  });

  describe('consultas y acciones', () => {
    it('obtener un comprobante invisible → 404', async () => {
      sri.obtenerComprobante.mockResolvedValue(null);
      await expect(service.obtener(CLAVE)).rejects.toThrow(NotFoundException);
    });

    it('XML no disponible → 404', async () => {
      sri.obtenerXmlAutorizado.mockResolvedValue(null);
      await expect(service.obtenerXml(CLAVE)).rejects.toThrow(
        NotFoundException,
      );
    });

    it.each(['reintentar', 'anular'] as const)(
      '%s un comprobante ajeno → 404 sin ejecutar la acción',
      async (accion) => {
        await expect(service[accion](CLAVE)).rejects.toThrow(NotFoundException);
        expect(sri.reintentarComprobante).not.toHaveBeenCalled();
        expect(sri.anularComprobante).not.toHaveBeenCalled();
      },
    );

    it.each([
      ['reintentar', 'reintentarComprobante'],
      ['anular', 'anularComprobante'],
    ] as const)('%s un comprobante propio', async (accion, metodo) => {
      repository.findComprobanteByClaveAcceso.mockResolvedValue({ id: '1' });
      await service[accion](CLAVE);
      expect(sri[metodo]).toHaveBeenCalledWith(CLAVE);
    });

    it('resume los comprobantes de una referencia sin datos internos', async () => {
      repository.findComprobantesPorReferencia.mockResolvedValue([
        {
          id: 'interno',
          tenant_id: TENANT,
          clave_acceso: CLAVE,
          estado: 'AUTORIZADO',
          importe_total: '30.00',
        },
      ]);
      const [fila] = await service.porReferencia('PAGO', '1');
      expect(fila).toMatchObject({ claveAcceso: CLAVE, total: 30 });
      expect(fila).not.toHaveProperty('tenant_id');
      expect(fila).not.toHaveProperty('id');
    });

    it('sincronizar con un RUC ajeno → 404', async () => {
      await expect(
        service.sincronizar(TENANT, { rucEmisor: '1790000000001' }),
      ).rejects.toThrow(NotFoundException);
      expect(sri.sincronizarConSri).not.toHaveBeenCalled();
    });

    it('sincronizar pasa solo los parámetros admitidos', async () => {
      await service.sincronizar(TENANT, { reintentar: true, limite: 10 });
      expect(sri.sincronizarConSri).toHaveBeenCalledWith({
        rucEmisor: undefined,
        reintentar: true,
        limite: 10,
      });
    });
  });
});
