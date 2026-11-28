import { BadRequestException, ConflictException } from '@nestjs/common';
import { FacturaService } from './factura.service';
import { NotaCreditoService } from './nota-credito.service';
import { NotaDebitoService } from './nota-debito.service';
import { RetencionService } from './retencion.service';
import { GuiaRemisionService } from './guia-remision.service';

/**
 * Reglas comunes a los cinco comprobantes: propietario obligatorio, secuencial
 * seguro, eventos con tenant y un único punto de no retorno hacia el SRI.
 */

const CLAVE = '2'.repeat(49);

const emisorBloque = {
  ruc: '0924383631001',
  razonSocial: 'Clínica Test',
  dirMatriz: 'Quito',
  establecimiento: '001',
  puntoEmision: '001',
  obligadoContabilidad: 'SI',
};
const comprador = {
  tipoIdentificacion: '05',
  identificacion: '1710034065',
  razonSocial: 'Paciente',
};
const impuesto = {
  codigo: '2',
  codigoPorcentaje: '0',
  tarifa: 0,
  baseImponible: 100,
  valor: 0,
};
const detalle = {
  codigoPrincipal: 'S1',
  descripcion: 'Consulta',
  cantidad: 1,
  precioUnitario: 100,
  descuento: 0,
  impuestos: [impuesto],
};
const sustento = {
  codDocModificado: '01',
  numDocModificado: '001-001-000000001',
  fechaEmisionDocSustento: '01/11/2026',
};

function build() {
  const client = {
    query: jest.fn().mockResolvedValue({ rows: [{ id: 'd' }] }),
  };
  const repository = {
    findEmisorByRuc: jest.fn().mockResolvedValue({
      id: 'emisor-1',
      tenant_id: 'tenant-1',
      ruc: emisorBloque.ruc,
      certificado_nombre: 'tenant-1/emisor-1/a.p12',
      certificado_password_encrypted: 'iv:enc',
    }),
    findPuntoEmision: jest
      .fn()
      .mockResolvedValue({ punto_emision_id: 'punto-1' }),
    executeInTransaction: jest.fn(async (fn: any) => fn(client)),
    getNextSecuencial: jest.fn().mockResolvedValue('000000008'),
    existeSecuencialVigente: jest.fn().mockResolvedValue(false),
    registrarSecuencialManual: jest.fn(),
    createComprobante: jest.fn().mockResolvedValue({ id: 'comp-1' }),
    createDetalles: jest.fn().mockResolvedValue([{ id: 'det-1' }]),
    createImpuestos: jest.fn(),
    createTotales: jest.fn(),
    createPagos: jest.fn(),
    createRetenciones: jest.fn(),
    createInfoAdicional: jest.fn(),
    createDetallesAdicionales: jest.fn(),
    saveXml: jest.fn(),
  };
  const xml = {
    buildFactura: jest.fn().mockReturnValue('<x/>'),
    buildNotaCredito: jest.fn().mockReturnValue('<x/>'),
    buildNotaDebito: jest.fn().mockReturnValue('<x/>'),
    buildRetencion: jest.fn().mockReturnValue('<x/>'),
    buildGuiaRemision: jest.fn().mockReturnValue('<x/>'),
  };
  const signer = { signXmlForEmisor: jest.fn().mockResolvedValue('<signed/>') };
  const soap = {
    enviarYAutorizar: jest.fn().mockResolvedValue({
      success: true,
      claveAcceso: CLAVE,
      estado: 'AUTORIZADO',
      numeroAutorizacion: CLAVE,
      mensajes: [],
    }),
  };
  const storage = { saveAllXmls: jest.fn().mockReturnValue({}) };
  const base = {
    validarIdentificacion: jest.fn(),
    validarTipoIdentificacionCatalogo: jest.fn(),
    validarImpuestosDetalles: jest.fn(),
    validarFormasPagoCatalogo: jest.fn(),
    validarDocumentoSustentoCatalogo: jest.fn(),
    validarRetencionesCatalogo: jest.fn(),
    getDefaultAmbiente: jest.fn().mockReturnValue('1'),
    injectProveedorRucInfoAdicional: jest.fn(async (campos) => campos),
  };
  const catalogo = {
    validateImpuestos: jest.fn().mockResolvedValue({ valid: true }),
  };
  const events = { emit: jest.fn() };
  const clave = { generate: jest.fn().mockReturnValue(CLAVE) };
  const args = [clave, xml, signer, soap, repository, storage, base] as any[];
  return { args, repository, signer, soap, events, catalogo, client };
}

type Harness = ReturnType<typeof build>;

const DOCUMENTOS = [
  {
    nombre: 'factura',
    tipo: '01',
    emiteResultado: true,
    crear: (h: Harness) => {
      const s = new (FacturaService as any)(...h.args, h.events);
      return (dto: any, o?: any) => s.emitirFactura(dto, o);
    },
    dto: () => ({
      fechaEmision: '26/11/2026',
      emisor: { ...emisorBloque },
      comprador: { ...comprador },
      detalles: [detalle],
      pagos: [{ formaPago: '01', total: 100 }],
    }),
  },
  {
    nombre: 'nota de crédito',
    tipo: '04',
    emiteResultado: true,
    crear: (h: Harness) => {
      const s = new (NotaCreditoService as any)(...h.args, h.events);
      return (dto: any, o?: any) => s.emitirNotaCredito(dto, o);
    },
    dto: () => ({
      fechaEmision: '26/11/2026',
      emisor: { ...emisorBloque },
      comprador: { ...comprador },
      ...sustento,
      motivo: 'Devolución',
      detalles: [detalle],
    }),
  },
  {
    nombre: 'nota de débito',
    tipo: '05',
    emiteResultado: false,
    crear: (h: Harness) => {
      const s = new (NotaDebitoService as any)(...h.args, h.catalogo, h.events);
      return (dto: any, o?: any) => s.emitirNotaDebito(dto, o);
    },
    dto: () => ({
      fechaEmision: '26/11/2026',
      emisor: { ...emisorBloque },
      comprador: { ...comprador },
      ...sustento,
      motivos: [{ razon: 'Mora', valor: 5 }],
      impuestos: [impuesto],
    }),
  },
  {
    nombre: 'retención',
    tipo: '07',
    emiteResultado: true,
    crear: (h: Harness) => {
      const s = new (RetencionService as any)(...h.args, h.events);
      return (dto: any, o?: any) => s.emitirRetencion(dto, o);
    },
    dto: () => ({
      fechaEmision: '26/11/2026',
      emisor: { ...emisorBloque },
      sujetoRetenido: { ...comprador },
      periodoFiscal: '11/2026',
      impuestos: [
        {
          codigo: '1',
          codigoRetencion: '312',
          baseImponible: 100,
          porcentajeRetener: 2,
          valorRetenido: 2,
          codDocSustento: '01',
          numDocSustento: '001-001-000000001',
          fechaEmisionDocSustento: '01/11/2026',
          totalSinImpuestos: 100,
          importeTotal: 100,
          impuestosDocSustento: [],
        },
      ],
    }),
  },
  {
    nombre: 'guía de remisión',
    tipo: '06',
    emiteResultado: false,
    crear: (h: Harness) => {
      const s = new (GuiaRemisionService as any)(...h.args, h.events);
      return (dto: any, o?: any) => s.emitirGuiaRemision(dto, o);
    },
    dto: () => ({
      emisor: { ...emisorBloque },
      fechaIniTransporte: '26/11/2026',
      fechaFinTransporte: '27/11/2026',
      dirPartida: 'Quito',
      rucTransportista: '0924383631001',
      tipoIdentificacionTransportista: '04',
      razonSocialTransportista: 'Transporte',
      placa: 'ABC123',
      destinatarios: [
        {
          identificacionDestinatario: '1710034065',
          razonSocialDestinatario: 'Paciente',
          dirDestinatario: 'Quito',
          motivoTraslado: 'Venta',
          detalles: [{ codigoInterno: 'S1', descripcion: 'x', cantidad: 1 }],
        },
      ],
    }),
  },
];

describe.each(DOCUMENTOS)(
  'Emisión multitenant — $nombre',
  ({ tipo, crear, dto, emiteResultado }) => {
    let h: Harness;
    let emitir: (dto: any, opciones?: any) => Promise<any>;
    const referencia = { tipo: 'PATIENT_PAYMENT', id: 'pago-1' };
    const evento = (nombre: string) =>
      h.events.emit.mock.calls.find((c) => c[0] === nombre)?.[1];

    beforeEach(() => {
      h = build();
      emitir = crear(h);
    });

    const nadaSalio = () => {
      expect(h.signer.signXmlForEmisor).not.toHaveBeenCalled();
      expect(h.soap.enviarYAutorizar).not.toHaveBeenCalled();
      expect(h.repository.createComprobante).not.toHaveBeenCalled();
    };

    describe('propietario', () => {
      it('emisor no visible para el tenant: no firma ni envía', async () => {
        h.repository.findEmisorByRuc.mockResolvedValue(null);
        await expect(emitir(dto())).rejects.toThrow(BadRequestException);
        nadaSalio();
        expect(h.repository.getNextSecuencial).not.toHaveBeenCalled();
      });

      it.each([undefined, '000000050'])(
        'sin punto de emisión (secuencial=%p) no envía',
        async (secuencial) => {
          h.repository.findPuntoEmision.mockResolvedValue(null);
          await expect(emitir({ ...dto(), secuencial })).rejects.toThrow(
            'Punto de emisión',
          );
          nadaSalio();
        },
      );

      it('busca el punto de emisión dentro del emisor resuelto', async () => {
        await emitir(dto());
        expect(h.repository.findPuntoEmision).toHaveBeenCalledWith(
          'emisor-1',
          '001',
          '001',
        );
      });

      it.each([
        { certificado_nombre: null },
        { certificado_password_encrypted: null },
      ])('sin certificado completo (%p) no envía', async (falta) => {
        h.repository.findEmisorByRuc.mockResolvedValue({
          id: 'emisor-1',
          tenant_id: 'tenant-1',
          certificado_nombre: 'a.p12',
          certificado_password_encrypted: 'x',
          ...falta,
        });
        await expect(emitir(dto())).rejects.toThrow('certificado');
        expect(h.soap.enviarYAutorizar).not.toHaveBeenCalled();
      });
    });

    describe('secuencial manual', () => {
      it('rechaza un número ya vigente antes de enviar', async () => {
        h.repository.existeSecuencialVigente.mockResolvedValue(true);
        await expect(emitir({ ...dto(), secuencial: '12' })).rejects.toThrow(
          ConflictException,
        );
        nadaSalio();
        expect(h.repository.registrarSecuencialManual).not.toHaveBeenCalled();
      });

      it('lo normaliza, lo comprueba y adelanta el contador', async () => {
        await emitir({ ...dto(), secuencial: '12' });

        expect(h.repository.existeSecuencialVigente).toHaveBeenCalledWith({
          puntoEmisionId: 'punto-1',
          tipoComprobante: tipo,
          ambiente: '1',
          secuencial: '000000012',
        });
        expect(h.repository.registrarSecuencialManual).toHaveBeenCalledWith(
          'punto-1',
          tipo,
          '000000012',
        );
        expect(h.repository.getNextSecuencial).not.toHaveBeenCalled();
      });
    });

    describe('registro del comprobante', () => {
      it('guarda el emisor y la referencia externa', async () => {
        await emitir(dto(), { referencia });

        expect(h.repository.createComprobante.mock.calls[0][0]).toMatchObject({
          emisor_id: 'emisor-1',
          punto_emision_id: 'punto-1',
          tipo_comprobante: tipo,
          tipo_sistema_externo: 'PATIENT_PAYMENT',
          id_referencia_externa: 'pago-1',
        });
      });

      it('sin referencia no inventa una', async () => {
        await emitir(dto());
        const guardado = h.repository.createComprobante.mock.calls[0][0];
        expect(guardado.id_referencia_externa).toBeUndefined();
      });
    });

    describe('punto de no retorno', () => {
      it('avisa la clave de acceso justo antes de enviar', async () => {
        const orden: string[] = [];
        h.soap.enviarYAutorizar.mockImplementation(async () => {
          orden.push('sri');
          return { success: true, estado: 'AUTORIZADO', mensajes: [] };
        });

        await emitir(dto(), {
          antesDeEnviar: async (c: string) => {
            await Promise.resolve();
            orden.push(`aviso:${c}`);
          },
        });

        expect(orden).toEqual([`aviso:${CLAVE}`, 'sri']);
      });

      it('si el aviso falla, no se envía nada', async () => {
        await expect(
          emitir(dto(), {
            antesDeEnviar: () => Promise.reject(new Error('no registrado')),
          }),
        ).rejects.toThrow('no registrado');
        expect(h.soap.enviarYAutorizar).not.toHaveBeenCalled();
        expect(h.repository.createComprobante).not.toHaveBeenCalled();
      });

      it('sin respuesta del SRI queda registrado como PENDIENTE', async () => {
        h.soap.enviarYAutorizar.mockRejectedValue(new Error('SRI timeout'));

        await expect(emitir(dto(), { referencia })).rejects.toThrow(
          'SRI timeout',
        );

        expect(h.repository.createComprobante.mock.calls[0][0]).toMatchObject({
          estado: 'PENDIENTE',
          clave_acceso: CLAVE,
          id_referencia_externa: 'pago-1',
        });
      });

      it('si además falla el registro, conserva el error del SRI', async () => {
        h.soap.enviarYAutorizar.mockRejectedValue(new Error('SRI timeout'));
        h.repository.createComprobante.mockRejectedValue(new Error('BD'));

        await expect(emitir(dto())).rejects.toThrow('SRI timeout');
      });
    });

    describe('eventos', () => {
      it('ningún evento sale sin tenant', async () => {
        await emitir(dto());
        for (const [, payload] of h.events.emit.mock.calls) {
          expect(payload.tenantId).toBe('tenant-1');
        }
      });

      it('un fallo de registro informa a qué tenant pertenece', async () => {
        h.repository.createComprobante.mockRejectedValue(new Error('BD'));

        await expect(emitir(dto(), { referencia })).rejects.toThrow('BD');

        expect(evento('comprobante.persistencia_fallida')).toMatchObject({
          tenantId: 'tenant-1',
          emisorId: 'emisor-1',
          referencia,
          claveAcceso: CLAVE,
        });
      });

      // Débito y guía no anuncian el resultado de la emisión directa
      if (!emiteResultado) return;

      it('autorizado incluye tenant, emisor y referencia', async () => {
        await emitir(dto(), { referencia });
        expect(evento('comprobante.autorizado')).toMatchObject({
          tenantId: 'tenant-1',
          emisorId: 'emisor-1',
          referencia,
          claveAcceso: CLAVE,
        });
      });

      it('rechazado incluye tenant y emisor', async () => {
        h.soap.enviarYAutorizar.mockResolvedValue({
          success: false,
          estado: 'DEVUELTA',
          mensajes: [],
        });
        await emitir(dto());
        expect(evento('comprobante.rechazado')).toMatchObject({
          tenantId: 'tenant-1',
          emisorId: 'emisor-1',
          estado: 'DEVUELTA',
        });
        expect(evento('comprobante.autorizado')).toBeUndefined();
      });
    });
  },
);
