import { Injectable, Logger, BadRequestException, Optional } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { extractRucFromClaveAcceso } from './utils/clave-acceso.utils';
import {
  calcularDiasHabilesEcuador,
  siguienteDiaHabil,
} from './utils/feriados.utils';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { DatabaseService } from '../../database';
import {
  SriSoapClient,
  FacturaService,
  NotaCreditoService,
  NotaDebitoService,
  RetencionService,
  GuiaRemisionService,
  XmlBuilderService,
  ContribuyenteCatastroService,
  ConsultaContribuyenteResult,
} from './services';
import { SriRepositoryService } from './services/sri-repository.service';
import { XmlStorageService } from './services/xml-storage.service';
import {
  CreateFacturaDto,
  FacturaResponseDto,
  CreateNotaCreditoDto,
  NotaCreditoResponseDto,
  CreateNotaDebitoDto,
  NotaDebitoResponseDto,
  CreateRetencionDto,
  RetencionResponseDto,
  CreateGuiaRemisionDto,
  GuiaRemisionResponseDto,
  EmisionEncoladaResponseDto,
} from './dto';
import { TIPO_COMPROBANTE_DESCRIPCIONES } from './constants';
import { TenantContext } from '../../common/tenant/tenant-context';
import { ESTADOS_RECHAZO } from './services/emision.helpers';
import type {
  OpcionesEmision,
  SriEmisionJob,
  TipoEmisionJob,
} from './processors/sri-emision.job';
import type { ComprobanteRecord } from './interfaces/repository.interface';

@Injectable()
export class SriService {
  private readonly logger = new Logger(SriService.name);

  constructor(
    private readonly sriSoapClient: SriSoapClient,
    private readonly repository: SriRepositoryService,
    private readonly xmlStorage: XmlStorageService,
    private readonly facturaService: FacturaService,
    private readonly notaCreditoService: NotaCreditoService,
    private readonly notaDebitoService: NotaDebitoService,
    private readonly retencionService: RetencionService,
    private readonly guiaRemisionService: GuiaRemisionService,
    private readonly eventEmitter: EventEmitter2,
    private readonly configService: ConfigService,
    private readonly xmlBuilder: XmlBuilderService,
    private readonly db: DatabaseService,
    @InjectQueue('sri-emision') private readonly emisionQueue: Queue,
    @Optional()
    private readonly catastroService?: ContribuyenteCatastroService,
  ) {}

  // ==========================================
  // FACTURA — Delegado a FacturaService
  // ==========================================

  /**
   * Emisión de facturas.
   *
   * Desde el 01/01/2026, la transmisión en tiempo real es obligatoria
   * (Resoluciones NAC-DGERCGC25-00000014 y NAC-DGERCGC25-00000017).
   * Por defecto, SRI_EMISION_ASYNC es 'false' para cumplir con emisión
   * síncrona (transmisión inmediata).
   *
   * El modo encolado (SRI_EMISION_ASYNC='true') se mantiene como
   * contingencia para cuando el SRI está caído. En ese caso, los
   * comprobantes se encolan y se procesan automáticamente cuando
   * el SRI vuelve a estar disponible.
   */

  async emitirFactura(
    dto: CreateFacturaDto,
    opciones?: OpcionesEmision,
  ): Promise<EmisionEncoladaResponseDto | FacturaResponseDto> {
    if (!this.emisionAsincrona()) {
      return this.facturaService.emitirFactura(dto, opciones);
    }
    return this.encolar('FACTURA', dto, opciones, 'Factura encolada');
  }

  async generarXmlPreview(dto: CreateFacturaDto): Promise<string> {
    return this.facturaService.generarXmlPreview(dto);
  }

  async generarFacturaFirmadaDebug(dto: CreateFacturaDto): Promise<{
    claveAcceso: string;
    xmlSinFirma: string;
    xmlFirmado: string;
  }> {
    return this.facturaService.generarFacturaFirmadaDebug(dto);
  }

  // ==========================================
  // NOTA DE CRÉDITO — Delegado a NotaCreditoService
  // ==========================================

  async emitirNotaCredito(
    dto: CreateNotaCreditoDto,
    opciones?: OpcionesEmision,
  ): Promise<EmisionEncoladaResponseDto | NotaCreditoResponseDto> {
    if (!this.emisionAsincrona()) {
      return this.notaCreditoService.emitirNotaCredito(dto, opciones);
    }
    return this.encolar('NOTA_CREDITO', dto, opciones, 'Nota de crédito encolada');
  }

  // ==========================================
  // NOTA DE DÉBITO — Delegado a NotaDebitoService
  // ==========================================

  async emitirNotaDebito(
    dto: CreateNotaDebitoDto,
    opciones?: OpcionesEmision,
  ): Promise<EmisionEncoladaResponseDto | NotaDebitoResponseDto> {
    if (!this.emisionAsincrona()) {
      return this.notaDebitoService.emitirNotaDebito(dto, opciones);
    }
    return this.encolar('NOTA_DEBITO', dto, opciones, 'Nota de débito encolada');
  }

  // ==========================================
  // RETENCIÓN — Delegado a RetencionService
  // ==========================================

  async emitirRetencion(
    dto: CreateRetencionDto,
    opciones?: OpcionesEmision,
  ): Promise<EmisionEncoladaResponseDto | RetencionResponseDto> {
    if (!this.emisionAsincrona()) {
      return this.retencionService.emitirRetencion(dto, opciones);
    }
    return this.encolar('RETENCION', dto, opciones, 'Retención encolada');
  }

  // ==========================================
  // GUÍA DE REMISIÓN — Delegado a GuiaRemisionService
  // ==========================================

  async emitirGuiaRemision(
    dto: CreateGuiaRemisionDto,
    opciones?: OpcionesEmision,
  ): Promise<EmisionEncoladaResponseDto | GuiaRemisionResponseDto> {
    if (!this.emisionAsincrona()) {
      return this.guiaRemisionService.emitirGuiaRemision(dto, opciones);
    }
    return this.encolar('GUIA_REMISION', dto, opciones, 'Guía de remisión encolada');
  }

  private emisionAsincrona(): boolean {
    return this.configService.get<string>('SRI_EMISION_ASYNC') === 'true';
  }

  /** El job lleva el tenant: el worker emite dentro de ese mismo alcance. */
  private async encolar(
    tipo: TipoEmisionJob,
    dto: SriEmisionJob['dto'],
    opciones: OpcionesEmision | undefined,
    mensaje: string,
  ): Promise<EmisionEncoladaResponseDto> {
    const data: SriEmisionJob = {
      tipo,
      dto,
      scope: TenantContext.require(),
      referencia: opciones?.referencia,
      idempotencia: opciones?.idempotencia,
    };
    const job = await this.emisionQueue.add('emision', data);
    this.logger.log(`${mensaje} con Job ID: ${job.id}`);
    return {
      mensaje: `${mensaje} para emisión asíncrona`,
      jobId: job.id!,
      estado: 'EN_COLA',
    };
  }

  // ==========================================
  // AUTORIZACIÓN Y VALIDACIÓN
  // ==========================================

  /**
   * Consulta el estado de autorización de un comprobante en el SRI
   */
  async consultarAutorizacion(
    claveAcceso: string,
  ): Promise<FacturaResponseDto> {
    const response = await this.sriSoapClient.autorizarComprobante(claveAcceso);

    if (response.autorizaciones && response.autorizaciones.autorizacion) {
      const auth = Array.isArray(response.autorizaciones.autorizacion)
        ? response.autorizaciones.autorizacion[0]
        : response.autorizaciones.autorizacion;

      return {
        success: auth.estado === 'AUTORIZADO',
        claveAcceso,
        estado: auth.estado,
        fechaAutorizacion: auth.fechaAutorizacion,
        numeroAutorizacion: auth.numeroAutorizacion,
        xmlAutorizado: auth.comprobante,
        mensajes: auth.mensajes?.mensaje
          ? Array.isArray(auth.mensajes.mensaje)
            ? auth.mensajes.mensaje
            : [auth.mensajes.mensaje]
          : [],
      };
    }

    return {
      success: false,
      claveAcceso,
      estado: 'NO ENCONTRADO',
      mensajes: [
        {
          identificador: '404',
          mensaje: 'No se encontró el comprobante',
          tipo: 'ADVERTENCIA',
        },
      ],
    };
  }

  /**
   * Valida la estructura de un XML firmado
   */
  async validarXml(
    xmlFirmado: string,
  ): Promise<{ valido: boolean; errores: string[] }> {
    const errores: string[] = [];

    if (!xmlFirmado || typeof xmlFirmado !== 'string') {
      return {
        valido: false,
        errores: [
          'El XML proporcionado está vacío o no es una cadena de texto válida.',
        ],
      };
    }

    // 1. Verificar que es XML parseable usando xmlBuilder
    try {
      await this.xmlBuilder.parseXml(xmlFirmado);
    } catch (e) {
      errores.push(`XML malformado: ${(e as Error).message}`);
      return { valido: false, errores };
    }

    // 2. Verificar tipo de comprobante
    const tiposValidos = [
      '<factura',
      '<notaCredito',
      '<notaDebito',
      '<comprobanteRetencion',
      '<guiaRemision',
    ];
    if (!tiposValidos.some((t) => xmlFirmado.includes(t))) {
      errores.push('El XML no contiene un tipo de comprobante válido');
    }

    // 3. Verificar firma digital
    if (!xmlFirmado.includes('<ds:Signature')) {
      errores.push('El XML no contiene firma digital XAdES-BES');
    }

    // 4. Verificar clave de acceso de 49 dígitos
    if (!xmlFirmado.match(/<claveAcceso>(\d{49})<\/claveAcceso>/)) {
      errores.push('No se encontró una clave de acceso válida de 49 dígitos');
    }

    return {
      valido: errores.length === 0,
      errores,
    };
  }

  // ==========================================
  // CONSULTA DE COMPROBANTES
  // ==========================================

  /**
   * Lista comprobantes con filtros y paginación
   */
  async listarComprobantes(filters: {
    rucEmisor?: string;
    emisorIds?: string[];
    identificacionComprador?: string;
    tipoComprobante?: string;
    estado?: string;
    estados?: string[];
    fechaDesde?: string;
    fechaHasta?: string;
    establecimiento?: string;
    puntoEmision?: string;
    page?: number;
    limit?: number;
    offset?: number;
    cursor?: string;
  }): Promise<{
    data: any[];
    meta: { total?: number; page: number; limit: number; totalPages?: number };
    nextCursor?: string | null;
    hasMore?: boolean;
  }> {
    const page = filters.page || 1;
    const limit = filters.limit || 20;
    const offset = filters.offset;

    const result = await this.repository.findComprobantes({
      ...filters,
      page: offset !== undefined ? Math.floor(offset / limit) + 1 : page,
      limit,
    });

    const hasMore = result.data.length > limit;
    const rows = hasMore ? result.data.slice(0, limit) : result.data;

    const data = rows.map((c) => ({
      id: c.id,
      tenantId: c.tenant_id,
      emisorId: c.emisor_id,
      referencia: this.referenciaDe(c),
      claveAcceso: c.clave_acceso,
      tipoComprobante: c.tipo_comprobante,
      tipoComprobanteDescripcion:
        TIPO_COMPROBANTE_DESCRIPCIONES[c.tipo_comprobante] ||
        c.tipo_comprobante,
      ambiente: c.ambiente,
      fechaEmision: c.fecha_emision,
      establecimiento: c.establecimiento,
      puntoEmision: c.punto_emision,
      secuencial: c.secuencial,
      rucEmisor: c.ruc_emisor,
      razonSocialEmisor: c.razon_social_emisor,
      identificacionComprador: c.identificacion_comprador,
      razonSocialComprador: c.razon_social_comprador,
      subtotal: parseFloat(c.subtotal) || 0,
      totalImpuestos: parseFloat(c.total_impuestos) || 0,
      total: parseFloat(c.total) || 0,
      estado: c.estado,
      fechaAutorizacion: c.fecha_autorizacion,
      numAutorizacion: c.num_autorizacion,
      createdAt: c.created_at,
      updatedAt: c.updated_at,
    }));

    let nextCursor: string | null = null;
    if (hasMore && rows.length > 0) {
      const lastItem = rows[rows.length - 1];
      nextCursor = Buffer.from(
        JSON.stringify({ createdAt: lastItem.created_at, id: lastItem.id }),
      ).toString('base64');
    }

    const meta: { total?: number; page: number; limit: number; totalPages?: number } = {
      page,
      limit,
    };

    if (!filters.cursor) {
      meta.total = result.total;
      meta.totalPages = Math.ceil(result.total / limit);
    }

    return {
      data,
      meta,
      nextCursor,
      hasMore,
    };
  }

  /**
   * Obtiene un comprobante por clave de acceso con sus detalles
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async obtenerComprobante(claveAcceso: string): Promise<any> {
    const comprobante =
      await this.repository.findComprobanteConDetalles(claveAcceso);
    if (!comprobante) {
      return null;
    }

    const detalles = await this.repository.findDetallesByComprobanteId(
      comprobante.id,
    );
    const infoAdicional =
      await this.repository.findInfoAdicionalByComprobanteId(comprobante.id);

    return {
      id: comprobante.id,
      referencia: this.referenciaDe(comprobante),
      claveAcceso: comprobante.clave_acceso,
      tipoComprobante: comprobante.tipo_comprobante,
      tipoComprobanteDescripcion:
        TIPO_COMPROBANTE_DESCRIPCIONES[comprobante.tipo_comprobante] ||
        comprobante.tipo_comprobante,
      ambiente: comprobante.ambiente,
      fechaEmision: comprobante.fecha_emision,
      establecimiento: comprobante.establecimiento,
      puntoEmision: comprobante.punto_emision,
      secuencial: comprobante.secuencial,
      rucEmisor: comprobante.ruc_emisor,
      razonSocialEmisor: comprobante.razon_social_emisor,
      identificacionComprador: comprobante.identificacion_comprador,
      razonSocialComprador: comprobante.razon_social_comprador,
      subtotal: parseFloat(comprobante.subtotal) || 0,
      totalImpuestos: parseFloat(comprobante.total_impuestos) || 0,
      total: parseFloat(comprobante.total) || 0,
      estado: comprobante.estado,
      fechaAutorizacion: comprobante.fecha_autorizacion,
      numAutorizacion: comprobante.num_autorizacion,
      createdAt: comprobante.created_at,
      updatedAt: comprobante.updated_at,
      detalles: detalles.map((d) => ({
        id: d.id,
        codigoPrincipal: d.codigo_principal,
        descripcion: d.descripcion,
        cantidad: parseFloat(d.cantidad) || 0,
        precioUnitario: parseFloat(d.precio_unitario) || 0,
        descuento: parseFloat(d.descuento) || 0,
        subtotal: parseFloat(d.subtotal) || 0,
      })),
      infoAdicional,
      xmlDisponible: comprobante.xml_disponible,
    };
  }

  /**
   * Obtiene el XML autorizado de un comprobante
   */
  async obtenerXmlAutorizado(claveAcceso: string): Promise<string | null> {
    const comprobante =
      await this.repository.findComprobanteByClaveAcceso(claveAcceso);
    if (!comprobante || !comprobante.id) {
      return null;
    }
    const xmlPath = await this.repository.findXmlAutorizado(comprobante.id);
    if (!xmlPath) {
      return null;
    }
    // Read XML content from file
    const rawXml = await this.xmlStorage.readXml(xmlPath);
    if (!rawXml) {
      return null;
    }
    if (rawXml.includes('<autorizacion>') || rawXml.includes('<autorizacion ')) {
      return rawXml;
    }
    const ambienteDesc = comprobante.ambiente === '2' ? 'PRODUCCIÓN' : 'PRUEBAS';
    const rawFechaAuth = comprobante.fecha_autorizacion || comprobante.created_at;
    let fechaAuthStr = '';
    if (rawFechaAuth) {
      const d = rawFechaAuth instanceof Date ? rawFechaAuth : new Date(rawFechaAuth);
      if (!isNaN(d.getTime())) {
        const dd = String(d.getDate()).padStart(2, '0');
        const mm = String(d.getMonth() + 1).padStart(2, '0');
        const yyyy = d.getFullYear();
        const hh = String(d.getHours()).padStart(2, '0');
        const min = String(d.getMinutes()).padStart(2, '0');
        const ss = String(d.getSeconds()).padStart(2, '0');
        fechaAuthStr = `${dd}/${mm}/${yyyy} ${hh}:${min}:${ss}`;
      } else {
        fechaAuthStr = String(rawFechaAuth);
      }
    }
    return `<?xml version="1.0" encoding="UTF-8"?>
<autorizacion>
  <estado>${comprobante.estado || 'AUTORIZADO'}</estado>
  <numeroAutorizacion>${comprobante.numero_autorizacion || comprobante.clave_acceso}</numeroAutorizacion>
  <fechaAutorizacion>${fechaAuthStr}</fechaAutorizacion>
  <ambiente>${ambienteDesc}</ambiente>
  <comprobante><![CDATA[${rawXml}]]></comprobante>
</autorizacion>`;
  }

  /**
   * Anula un comprobante que NO ha sido autorizado por el SRI
   * Solo permite anular comprobantes con estado diferente a AUTORIZADO
   *
   * Validaciones:
   * - #3: Bloquear anulación de facturas a consumidor final (identificación 9999999999999)
   * - #4: Validar plazo de anulación en línea (hasta día 7 del mes siguiente a la emisión)
   */
  async anularComprobante(
    claveAcceso: string,
  ): Promise<{ message: string; claveAcceso: string; estadoAnterior: string }> {
    const comprobante =
      await this.repository.findComprobanteByClaveAcceso(claveAcceso);

    if (!comprobante) {
      throw new BadRequestException(`Comprobante ${claveAcceso} no encontrado`);
    }

    const estadoActual = comprobante.estado;

    // No permitir anular comprobantes autorizados
    if (estadoActual === 'AUTORIZADO') {
      throw new BadRequestException(
        'No se puede anular un comprobante que ya fue AUTORIZADO por el SRI. ' +
          'Para anular comprobantes autorizados, debe emitir una Nota de Crédito.',
      );
    }

    // No permitir anular si ya está anulado
    if (estadoActual === 'ANULADO') {
      throw new BadRequestException('El comprobante ya está ANULADO');
    }

    // #3: Bloquear anulación de facturas a consumidor final
    if (
      comprobante.tipo_comprobante === '01' &&
      comprobante.receptor_identificacion === '9999999999999'
    ) {
      throw new BadRequestException(
        'No se puede anular una factura emitida a Consumidor Final (identificación 9999999999999). ' +
          'Las facturas a consumidor final no son anulables en línea.',
      );
    }

    // #4: Validar plazo de anulación en línea (hasta día 7 del mes siguiente a la emisión)
    // Excepción: retenciones ISD no tienen plazo de anulación (Art. 26 Reglamento ISD)
    const esRetencionISD =
      comprobante.tipo_comprobante === '07' &&
      await this.esComprobanteRetencionISD(comprobante.id as string);

    if (!esRetencionISD) {
      const fechaEmision = new Date(comprobante.fecha_emision);
      const ahora = new Date();
      const dia7MesSiguiente = new Date(
        fechaEmision.getFullYear(),
        fechaEmision.getMonth() + 1,
        7,
        23, 59, 59, 999,
      );

      // NAC-DGERCGC25-00000017: si el día 7 cae en fin de semana o feriado,
      // el plazo se extiende al siguiente día hábil
      const plazoFinal = siguienteDiaHabil(dia7MesSiguiente);

      if (ahora > plazoFinal) {
        throw new BadRequestException(
          `El plazo para anular en línea ha expirado. Solo se puede anular hasta el día 7 del mes siguiente a la emisión ` +
            `(límite: ${plazoFinal.toLocaleDateString('es-EC')}). ` +
            `Fecha de emisión del comprobante: ${fechaEmision.toLocaleDateString('es-EC')}.`,
        );
      }
    }

    // Actualizar estado a ANULADO
    await this.repository.updateComprobante(comprobante.id as string, {
      estado: 'ANULADO',
      estado_sri: 'ANULADO',
    });

    this.logger.log(
      `Comprobante ${claveAcceso} anulado. Estado anterior: ${estadoActual}`,
    );

    // #6: Emitir evento de anulación para notificación
    this.eventEmitter.emit('comprobante.anulado', {
      ...this.contextoDe(comprobante),
      claveAcceso,
      tipoComprobante: comprobante.tipo_comprobante,
      estadoAnterior: estadoActual,
    });

    return {
      message: 'Comprobante anulado exitosamente',
      claveAcceso,
      estadoAnterior: estadoActual,
    };
  }

  /**
   * Reintenta enviar un comprobante DEVUELTA al SRI
   * Lee el XML firmado guardado y lo reenvía
   */
  async reintentarComprobante(claveAcceso: string): Promise<{
    claveAcceso: string;
    estado: string;
    fechaAutorizacion?: string;
    mensaje: string;
    errores?: string[];
  }> {
    const comprobante =
      await this.repository.findComprobanteByClaveAcceso(claveAcceso);

    if (!comprobante) {
      throw new BadRequestException(`Comprobante ${claveAcceso} no encontrado`);
    }

    const estadoActual = comprobante.estado;

    // Solo permitir reintentar si está DEVUELTA o RECHAZADO
    const estadosReintentables = [
      'DEVUELTA',
      'RECHAZADO',
      'PENDIENTE',
      'EN PROCESO',
    ];
    if (!estadosReintentables.includes(estadoActual)) {
      throw new BadRequestException(
        `No se puede reintentar un comprobante con estado ${estadoActual}. ` +
          `Solo se pueden reintentar comprobantes con estado: ${estadosReintentables.join(', ')}`,
      );
    }

    // Obtener path del XML firmado desde la BD
    const xmlRecord = await this.repository.findXmlByComprobanteId(
      comprobante.id!,
    );

    if (!xmlRecord?.xml_firmado_path) {
      throw new BadRequestException(
        `No existe registro de XML firmado para el comprobante ${claveAcceso}. ` +
          `El comprobante no puede ser reenviado.`,
      );
    }

    // Normalizar path para cross-platform (Windows/Linux)
    const xmlFirmadoPath = xmlRecord.xml_firmado_path.replace(/\\/g, '/');
    const xmlFirmado = this.xmlStorage.readXml(xmlFirmadoPath);

    if (!xmlFirmado) {
      throw new BadRequestException(
        `No se encontró el archivo XML firmado en: ${xmlFirmadoPath}. ` +
          `El archivo puede haber sido eliminado.`,
      );
    }

    if (SriRepositoryService.ESTADOS_LIBERADOS.includes(estadoActual)) {
      await this.asegurarReenvioSinDuplicados(comprobante);
    }

    this.logger.log(`Reenviando comprobante ${claveAcceso} al SRI`);

    // Reenviar al SRI
    const resultado = await this.sriSoapClient.enviarYAutorizar(
      xmlFirmado,
      claveAcceso,
    );

    // Actualizar estado del comprobante
    const esAutorizado = resultado.success && resultado.estado === 'AUTORIZADO';
    const nuevoEstado = esAutorizado ? 'AUTORIZADO' : resultado.estado;

    await this.repository.updateComprobante(comprobante.id as string, {
      estado: nuevoEstado,
      estado_sri: resultado.estado,
      fecha_autorizacion: resultado.fechaAutorizacion,
      numero_autorizacion: resultado.numeroAutorizacion,
    });

    // Si fue autorizado, guardar XML autorizado
    if (esAutorizado && resultado.xmlAutorizado) {
      // Extraer datos para guardar el XML
      const rucEmisor = extractRucFromClaveAcceso(claveAcceso);
      const fecha = new Date(comprobante.fecha_emision);

      const autorizadoPath = this.xmlStorage.saveXml(
        rucEmisor,
        claveAcceso,
        fecha,
        'autorizado',
        resultado.xmlAutorizado,
      );
      await this.repository.saveXml({
        comprobante_id: comprobante.id as string,
        xml_autorizado_path: autorizadoPath,
      });
    }

    this.logger.log(
      `Comprobante ${claveAcceso} reenviado. Nuevo estado: ${nuevoEstado}`,
    );

    if (esAutorizado || ESTADOS_RECHAZO.includes(resultado.estado)) {
      this.eventEmitter.emit(
        esAutorizado ? 'comprobante.autorizado' : 'comprobante.rechazado',
        {
          ...this.contextoDe(comprobante),
          claveAcceso,
          tipoComprobante: comprobante.tipo_comprobante,
          estado: nuevoEstado,
          fechaAutorizacion: resultado.fechaAutorizacion,
          numeroAutorizacion: resultado.numeroAutorizacion,
          mensajes: resultado.mensajes,
        },
      );
    }

    // Convert mensajes to string array
    const errores = resultado.mensajes.map(
      (m) =>
        `[${m.tipo}] ${m.identificador}: ${m.mensaje}${m.informacionAdicional ? ` - ${m.informacionAdicional}` : ''}`,
    );

    return {
      claveAcceso,
      estado: nuevoEstado,
      fechaAutorizacion: resultado.fechaAutorizacion,
      mensaje: esAutorizado
        ? 'Comprobante autorizado exitosamente'
        : `Comprobante ${nuevoEstado.toLowerCase()}`,
      errores: errores.length > 0 ? errores : undefined,
    };
  }

  /**
   * Verifica el estado de un comprobante directamente en el SRI
   * NO modifica la BD local, solo consulta
   */
  async verificarEnSri(claveAcceso: string): Promise<{
    claveAcceso: string;
    existeEnSri: boolean;
    estado: string;
    fechaAutorizacion?: string;
    numeroAutorizacion?: string;
    mensajes?: string[];
    estadoLocal?: string;
    sincronizado: boolean;
  }> {
    if (claveAcceso.length !== 49) {
      throw new BadRequestException('La clave de acceso debe tener 49 dígitos');
    }

    // 1. Consultar estado en nuestra BD
    const comprobanteLocal =
      await this.repository.findComprobanteByClaveAcceso(claveAcceso);
    const estadoLocal = comprobanteLocal?.estado;

    // 2. Consultar directamente al SRI
    this.logger.log(`Consultando estado en SRI para: ${claveAcceso}`);
    const respuestaSri =
      await this.sriSoapClient.autorizarComprobante(claveAcceso);

    // 3. Analizar respuesta del SRI
    let existeEnSri = false;
    let estadoSri = 'NO EXISTE';
    let fechaAutorizacion: string | undefined;
    let numeroAutorizacion: string | undefined;
    let mensajes: string[] = [];

    if (
      respuestaSri.autorizaciones &&
      respuestaSri.autorizaciones.autorizacion
    ) {
      existeEnSri = true;
      const auth = Array.isArray(respuestaSri.autorizaciones.autorizacion)
        ? respuestaSri.autorizaciones.autorizacion[0]
        : respuestaSri.autorizaciones.autorizacion;

      estadoSri = auth.estado || 'DESCONOCIDO';
      fechaAutorizacion = auth.fechaAutorizacion;
      numeroAutorizacion = auth.numeroAutorizacion;

      // Extraer mensajes si los hay
      if (auth.mensajes?.mensaje) {
        const msgs = Array.isArray(auth.mensajes.mensaje)
          ? auth.mensajes.mensaje
          : [auth.mensajes.mensaje];
        mensajes = msgs.map(
          (m: any) =>
            `[${m.tipo || 'INFO'}] ${m.identificador || ''}: ${m.mensaje || ''}`,
        );
      }
    }

    // 4. Determinar si está sincronizado
    const sincronizado =
      estadoLocal === estadoSri ||
      (estadoLocal === 'AUTORIZADO' && estadoSri === 'AUTORIZADO');

    this.logger.log(
      `Estado SRI: ${estadoSri}, Estado Local: ${estadoLocal || 'No existe'}, Sincronizado: ${sincronizado}`,
    );

    return {
      claveAcceso,
      existeEnSri,
      estado: estadoSri,
      fechaAutorizacion,
      numeroAutorizacion,
      mensajes: mensajes.length > 0 ? mensajes : undefined,
      estadoLocal: estadoLocal || undefined,
      sincronizado,
    };
  }

  /**
   * Consulta y valida automáticamente un RUC (13 dígitos) o Cédula (10 dígitos)
   * contra el algoritmo oficial (Módulo 10/11) y el Catastro público del SRI.
   */
  async consultarContribuyente(
    identificacion: string,
  ): Promise<ConsultaContribuyenteResult> {
    if (!this.catastroService) {
      throw new BadRequestException('Servicio de catastro SRI no disponible');
    }
    return this.catastroService.consultarContribuyente(identificacion);
  }

  /**
   * Sincroniza comprobantes pendientes con el SRI
   * Flujo inteligente:
   * 1. Consulta SRI primero (evita duplicados)
   * 2. Si AUTORIZADO en SRI → actualiza BD local
   * 3. Si NO EXISTE en SRI y reintentar=true → reenvía XML firmado
   */
  async sincronizarConSri(options: {
    rucEmisor?: string;
    estados?: string[];
    reintentar?: boolean;
    limite?: number;
  }): Promise<{
    procesados: number;
    actualizados: number;
    reintentados: number;
    errores: number;
    detalle: Array<{
      claveAcceso: string;
      estadoAnterior: string;
      estadoSri: string;
      accion: string;
    }>;
  }> {
    const estados = options.estados || ['PENDIENTE', 'EN PROCESO', 'DEVUELTA'];
    const reintentar = options.reintentar || false;
    const limiteGlobal = Math.min(
      options.limite || 200,
      this.configService.get<number>('SRI_SYNC_MAX_LIMIT', 500),
    );
    const BATCH_SIZE = 50;

    this.logger.log(
      `Sincronizando comprobantes con estados: ${estados.join(', ')}, reintentar: ${reintentar}, limite: ${limiteGlobal}`,
    );

    const detalle: Array<{
      claveAcceso: string;
      estadoAnterior: string;
      estadoSri: string;
      accion: string;
    }> = [];
    let actualizados = 0;
    let reintentados = 0;
    let errores = 0;
    let totalProcesados = 0;
    let cursor: string | undefined;
    let hasMore = true;

    while (hasMore && totalProcesados < limiteGlobal) {
      const batchLimit = Math.min(BATCH_SIZE, limiteGlobal - totalProcesados);

      // Obtener lote de comprobantes pendientes
      const resultado = await this.listarComprobantes({
        rucEmisor: options.rucEmisor,
        estados,
        limit: batchLimit,
        cursor,
      });

      // El WHERE ya filtra por estados en la query SQL, no necesitamos .filter() redundante
      const comprobantes = resultado.data;

      if (comprobantes.length === 0) {
        hasMore = false;
        break;
      }

      // Avanzar por cursor: cada comprobante se consulta una sola vez
      cursor = resultado.nextCursor ?? undefined;
      if (!cursor) {
        hasMore = false;
      }

      // Rate limiting configurable para evitar baneos de IP del SRI
      const delayMs = this.configService.get<number>('SRI_REQUEST_DELAY_MS', 150);
      let syncProcessed = 0;

      for (const comp of comprobantes) {
        try {
          const estadoAnterior = comp.estado;

          this.logger.log(
            `Consultando SRI para: ...${comp.claveAcceso.slice(-8)}`,
          );
          const respuestaSri = await this.sriSoapClient.autorizarComprobante(
            comp.claveAcceso,
          );

          let estadoSri = 'NO EXISTE';
          let accion = 'SIN_CAMBIOS';

          if (
            respuestaSri.autorizaciones &&
            respuestaSri.autorizaciones.autorizacion
          ) {
            const auth = Array.isArray(respuestaSri.autorizaciones.autorizacion)
              ? respuestaSri.autorizaciones.autorizacion[0]
              : respuestaSri.autorizaciones.autorizacion;

            estadoSri = auth.estado || 'DESCONOCIDO';

            if (auth.estado === 'AUTORIZADO') {
              await this.repository.updateComprobante(comp.id as string, {
                estado: 'AUTORIZADO',
                estado_sri: 'AUTORIZADO',
                fecha_autorizacion: auth.fechaAutorizacion,
                numero_autorizacion: auth.numeroAutorizacion,
              });

              if (auth.comprobante) {
                const fecha = new Date(comp.fechaEmision);
                const ruc = extractRucFromClaveAcceso(comp.claveAcceso);
                const autorizadoPath = this.xmlStorage.saveXml(
                  ruc,
                  comp.claveAcceso,
                  fecha,
                  'autorizado',
                  auth.comprobante,
                );
                await this.repository.saveXml({
                  comprobante_id: comp.id as string,
                  xml_autorizado_path: autorizadoPath,
                });
              }

              accion = 'ACTUALIZADO';
              actualizados++;
              this.logger.log(
                `...${comp.claveAcceso.slice(-8)}: Actualizado a AUTORIZADO desde SRI`,
              );

              this.eventEmitter.emit('comprobante.autorizado', {
                tenantId: comp.tenantId,
                referencia: comp.referencia,
                emisorId: comp.emisorId,
                claveAcceso: comp.claveAcceso,
                tipoComprobante: comp.tipoComprobante,
                secuencial: comp.secuencial,
                fechaAutorizacion: auth.fechaAutorizacion,
                numeroAutorizacion: auth.numeroAutorizacion,
              });
            } else if (
              (auth.estado as string) === 'RECHAZADO' ||
              (auth.estado as string) === 'DEVUELTA' ||
              (auth.estado as string) === 'NO AUTORIZADO'
            ) {
              await this.repository.updateComprobante(comp.id as string, {
                estado: auth.estado as string,
                estado_sri: auth.estado as string,
              });

              accion = 'ACTUALIZADO';
              actualizados++;
              this.logger.log(
                `...${comp.claveAcceso.slice(-8)}: Actualizado a ${auth.estado} desde SRI`,
              );

              this.eventEmitter.emit('comprobante.rechazado', {
                tenantId: comp.tenantId,
                referencia: comp.referencia,
                emisorId: comp.emisorId,
                claveAcceso: comp.claveAcceso,
                tipoComprobante: comp.tipoComprobante,
                estado: auth.estado as string,
                mensajes: auth.mensajes?.mensaje || [],
              });
            }
          } else {
            if (reintentar) {
              try {
                await this.reintentarComprobante(comp.claveAcceso);
                accion = 'REINTENTADO';
                reintentados++;
                this.logger.log(
                  `...${comp.claveAcceso.slice(-8)}: Reenviado al SRI`,
                );
              } catch (retryError) {
                accion = 'ERROR_REINTENTO';
                errores++;
                this.logger.error(
                  `...${comp.claveAcceso.slice(-8)}: Error al reintentar - ${(retryError as Error).message}`,
                );
              }
            } else {
              accion = 'PENDIENTE_REINTENTO';
            }
          }

          detalle.push({
            claveAcceso: comp.claveAcceso,
            estadoAnterior,
            estadoSri,
            accion,
          });
        } catch (error) {
          errores++;
          detalle.push({
            claveAcceso: comp.claveAcceso,
            estadoAnterior: comp.estado,
            estadoSri: 'ERROR',
            accion: `ERROR: ${(error as Error).message}`,
          });
          this.logger.error(
            `Error procesando ...${comp.claveAcceso.slice(-8)}: ${(error as Error).message}`,
          );
        } finally {
          // Delay entre llamadas para no saturar el SRI
          syncProcessed++;
          if (syncProcessed % 50 === 0) {
            this.logger.log(
              `Sincronización progreso: ${totalProcesados + syncProcessed}/${limiteGlobal}`,
            );
          }
          if (syncProcessed < comprobantes.length) {
            await new Promise((resolve) => setTimeout(resolve, delayMs));
          }
        }
      }

      totalProcesados += comprobantes.length;
    }

    this.logger.log(
      `Sincronización completada: ${totalProcesados} procesados, ${actualizados} actualizados, ${reintentados} reintentados, ${errores} errores`,
    );

    return {
      procesados: totalProcesados,
      actualizados,
      reintentados,
      errores,
      detalle,
    };
  }

  // ==========================================
  // ANULACIÓN CON ACEPTACIÓN DEL RECEPTOR (#5)
  // ==========================================

  /**
   * Crea una solicitud de anulación que requiere aceptación del receptor.
   * Aplica para retenciones (07), notas de crédito (04) y notas de débito (05).
   * El receptor tiene 5 días hábiles para responder.
   */
  async crearSolicitudAnulacion(
    claveAcceso: string,
    motivo?: string,
  ): Promise<{
    id: string;
    claveAcceso: string;
    estado: string;
    mensaje: string;
  }> {
    const comprobante =
      await this.repository.findComprobanteByClaveAcceso(claveAcceso);

    if (!comprobante) {
      throw new BadRequestException(`Comprobante ${claveAcceso} no encontrado`);
    }

    const tiposRequierenAceptacion = ['04', '05', '07'];
    if (!tiposRequierenAceptacion.includes(comprobante.tipo_comprobante)) {
      throw new BadRequestException(
        'Solo las retenciones, notas de crédito y notas de débito requieren aceptación del receptor para anulación.',
      );
    }

    if (comprobante.estado === 'AUTORIZADO') {
      throw new BadRequestException(
        'No se puede anular un comprobante AUTORIZADO. Emita una nota de crédito.',
      );
    }

    if (comprobante.estado === 'ANULADO') {
      throw new BadRequestException('El comprobante ya está ANULADO');
    }

    // Verificar si ya existe una solicitud pendiente
    const existing = await this.db.query(
      `SELECT id, estado FROM anulacion_solicitudes WHERE comprobante_clave_acceso = $1 AND estado = 'PENDIENTE'`,
      [claveAcceso],
    );
    if (existing.rows.length > 0) {
      throw new BadRequestException(
        `Ya existe una solicitud de anulación pendiente (ID: ${existing.rows[0].id}) para este comprobante.`,
      );
    }

    // NAC-DGERCGC25-00000017: Auto-anulación sin aceptación del receptor
    // cuando el receptor es del exterior (tipo identificación '08') o fallecido.
    // En estos casos, la anulación procede automáticamente al ingresar la solicitud.
    const esAutoAnulable = await this.esAnulacionAutomatica(comprobante);

    if (esAutoAnulable) {
      // Anular directamente sin crear solicitud pendiente
      await this.repository.updateComprobante(comprobante.id as string, {
        estado: 'ANULADO',
        estado_sri: 'ANULADO',
      });

      // Registrar la solicitud como ACEPTADA automáticamente
      const result = await this.db.query(
        `INSERT INTO anulacion_solicitudes (comprobante_clave_acceso, tipo_comprobante, emisor_ruc, receptor_identificacion, motivo_solicitud, estado, respuesta_motivo, respondido_at)
         VALUES ($1, $2, $3, $4, $5, 'ACEPTADA', 'Anulación automática - receptor exterior/fallecido', NOW())
         RETURNING id, estado`,
        [
          claveAcceso,
          comprobante.tipo_comprobante,
          extractRucFromClaveAcceso(claveAcceso),
          comprobante.receptor_identificacion || '',
          motivo || null,
        ],
      );

      const solicitud = result.rows[0];
      this.logger.log(
        `Auto-anulación procesada para ${claveAcceso}. Receptor exterior/fallecido. ID: ${solicitud.id}`,
      );

      this.eventEmitter.emit('comprobante.anulado', {
        ...this.contextoDe(comprobante),
        claveAcceso,
        tipoComprobante: comprobante.tipo_comprobante,
        estadoAnterior: comprobante.estado,
      });

      return {
        id: solicitud.id,
        claveAcceso,
        estado: 'ACEPTADA',
        mensaje: 'Anulación automática procesada. El receptor es del exterior o fallecido, no se requiere aceptación.',
      };
    }

    const result = await this.db.query(
      `INSERT INTO anulacion_solicitudes (comprobante_clave_acceso, tipo_comprobante, emisor_ruc, receptor_identificacion, motivo_solicitud)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, estado`,
      [
        claveAcceso,
        comprobante.tipo_comprobante,
        extractRucFromClaveAcceso(claveAcceso),
        comprobante.receptor_identificacion || '',
        motivo || null,
      ],
    );

    const solicitud = result.rows[0];
    this.logger.log(
      `Solicitud de anulación creada para ${claveAcceso}. ID: ${solicitud.id}`,
    );

    return {
      id: solicitud.id,
      claveAcceso,
      estado: solicitud.estado,
      mensaje: 'Solicitud de anulación creada. El receptor tiene 5 días hábiles para responder.',
    };
  }

  /**
   * El receptor responde a una solicitud de anulación (aceptar o rechazar).
   */
  async responderSolicitudAnulacion(
    solicitudId: string,
    respuesta: 'ACEPTADA' | 'RECHAZADA',
    motivoRespuesta?: string,
  ): Promise<{
    solicitudId: string;
    claveAcceso: string;
    estado: string;
    mensaje: string;
  }> {
    const solicitud = await this.buscarSolicitud(solicitudId);

    if (!solicitud) {
      throw new BadRequestException(`Solicitud de anulación ${solicitudId} no encontrada`);
    }

    if (solicitud.estado !== 'PENDIENTE') {
      throw new BadRequestException(
        `La solicitud ya fue respondida (estado: ${solicitud.estado})`,
      );
    }

    // Verificar plazo de 5 días hábiles
    const creadoAt = new Date(solicitud.creado_at);
    const ahora = new Date();
    const diasHabiles = this.calcularDiasHabiles(creadoAt, ahora);
    if (diasHabiles > 5) {
      await this.db.query(
        `UPDATE anulacion_solicitudes SET estado = 'EXPIRADA', actualizado_at = NOW() WHERE id = $1`,
        [solicitudId],
      );
      throw new BadRequestException(
        'El plazo de 5 días hábiles para responder ha expirado.',
      );
    }

    await this.db.query(
      `UPDATE anulacion_solicitudes
       SET estado = $1, respuesta_motivo = $2, respondido_at = NOW(), actualizado_at = NOW()
       WHERE id = $3`,
      [respuesta, motivoRespuesta || null, solicitudId],
    );

    if (respuesta === 'ACEPTADA') {
      // Anular el comprobante
      const anulado = await this.repository.updateComprobanteByClaveAcceso(
        solicitud.comprobante_clave_acceso,
        { estado: 'ANULADO', estado_sri: 'ANULADO' },
      );

      this.eventEmitter.emit('comprobante.anulado', {
        ...this.contextoDe(anulado),
        claveAcceso: solicitud.comprobante_clave_acceso,
        tipoComprobante: solicitud.tipo_comprobante,
        estadoAnterior: 'AUTORIZADO',
      });

      this.logger.log(
        `Comprobante ${solicitud.comprobante_clave_acceso} anulado por aceptación del receptor.`,
      );
    } else {
      this.logger.log(
        `Solicitud de anulación ${solicitudId} rechazada por el receptor.`,
      );
    }

    return {
      solicitudId,
      claveAcceso: solicitud.comprobante_clave_acceso,
      estado: respuesta,
      mensaje:
        respuesta === 'ACEPTADA'
          ? 'Anulación aceptada. El comprobante ha sido anulado.'
          : 'Anulación rechazada por el receptor.',
    };
  }

  /**
   * Consulta el estado de una solicitud de anulación.
   */
  async consultarSolicitudAnulacion(solicitudId: string): Promise<{
    id: string;
    comprobanteClaveAcceso: string;
    tipoComprobante: string;
    emisorRuc: string;
    receptorIdentificacion: string;
    estado: string;
    motivoSolicitud?: string;
    respuestaMotivo?: string;
    respondidoAt?: string;
    creadoAt: string;
  }> {
    const s = await this.buscarSolicitud(solicitudId);

    if (!s) {
      throw new BadRequestException(`Solicitud ${solicitudId} no encontrada`);
    }
    return {
      id: s.id,
      comprobanteClaveAcceso: s.comprobante_clave_acceso,
      tipoComprobante: s.tipo_comprobante,
      emisorRuc: s.emisor_ruc,
      receptorIdentificacion: s.receptor_identificacion,
      estado: s.estado,
      motivoSolicitud: s.motivo_solicitud,
      respuestaMotivo: s.respuesta_motivo,
      respondidoAt: s.respondido_at,
      creadoAt: s.creado_at,
    };
  }

  /** Solicitud de anulación visible para el tenant actual. */
  private async buscarSolicitud(solicitudId: string): Promise<any> {
    const result = await this.db.query(
      `SELECT s.* FROM anulacion_solicitudes s
       WHERE s.id = $1
         AND ($2::uuid IS NULL OR EXISTS (
           SELECT 1 FROM comprobantes c
           WHERE c.clave_acceso = s.comprobante_clave_acceso AND c.tenant_id = $2))`,
      [solicitudId, TenantContext.tenantFilter()],
    );
    return result.rows[0];
  }

  private referenciaDe(c?: {
    tipo_sistema_externo?: string;
    id_referencia_externa?: string;
  }): { tipo: string; id: string } | undefined {
    return c?.id_referencia_externa
      ? { tipo: c.tipo_sistema_externo ?? '', id: c.id_referencia_externa }
      : undefined;
  }

  /** Propietario de un comprobante guardado, para sus eventos. */
  private contextoDe(c?: ComprobanteRecord | null) {
    return {
      tenantId: c?.tenant_id,
      emisorId: c?.emisor_id,
      referencia: this.referenciaDe(c ?? undefined),
    };
  }

  /**
   * Reenviar un comprobante rechazado no debe duplicar un número ni un origen
   * que otro comprobante vigente haya ocupado entre tanto.
   */
  private async asegurarReenvioSinDuplicados(
    comprobante: ComprobanteRecord,
  ): Promise<void> {
    const numeroOcupado = await this.repository.existeSecuencialVigente({
      puntoEmisionId: comprobante.punto_emision_id,
      tipoComprobante: comprobante.tipo_comprobante,
      ambiente: comprobante.ambiente,
      secuencial: comprobante.secuencial,
      excluirId: comprobante.id,
    });
    if (numeroOcupado) {
      throw new BadRequestException(
        `El secuencial ${comprobante.secuencial} ya lo usa otro comprobante vigente; no se puede reenviar`,
      );
    }

    if (!comprobante.id_referencia_externa) return;
    const delMismoOrigen = await this.repository.findComprobantesPorReferencia(
      comprobante.tipo_sistema_externo ?? '',
      comprobante.id_referencia_externa,
    );
    const reemplazo = delMismoOrigen.find(
      (otro) =>
        otro.id !== comprobante.id &&
        otro.tipo_comprobante === comprobante.tipo_comprobante &&
        !SriRepositoryService.ESTADOS_LIBERADOS.includes(otro.estado),
    );
    if (reemplazo) {
      throw new BadRequestException(
        `Ya se emitió otro comprobante para el mismo origen (${reemplazo.clave_acceso}); no se puede reenviar`,
      );
    }
  }

  /**
   * Calcula días hábiles entre dos fechas (excluyendo fines de semana
   * y feriados nacionales del Ecuador).
   */
  private calcularDiasHabiles(inicio: Date, fin: Date): number {
    return calcularDiasHabilesEcuador(inicio, fin);
  }

  /**
   * NAC-DGERCGC25-00000017: Determina si la anulación es automática
   * (sin requerir aceptación del receptor) cuando el receptor:
   * - Es del exterior (tipo identificación '08')
   * - Se encuentra registrado como "fallecido" en el Registro Civil
   *
   * Nota: La verificación de fallecidos requiere integración con Registro Civil.
   * Por ahora se implementa la lógica de exterior. La verificación de fallecidos
   * se puede agregar mediante un servicio externo o consulta a la BD de emisores.
   */
  private async esAnulacionAutomatica(comprobante: any): Promise<boolean> {
    // Receptor del exterior: tipo identificación '08' (IDENTIFICACION_EXTERIOR)
    if (comprobante.receptor_tipo_identificacion === '08') {
      return true;
    }

    // Receptor fallecido: verificar flag en la BD o servicio externo
    // TODO: Integrar con Registro Civil para verificar estado de la persona
    // Por ahora, se puede marcar manualmente via info_adicional o campo en comprobantes
    if (comprobante.receptor_fallecido === true) {
      return true;
    }

    return false;
  }

  /**
   * Verifica si un comprobante de retención contiene retenciones de ISD
   * (Impuesto a la Salida de Divisas), las cuales están exentas del plazo
   * de anulación del día 7 per NAC-DGERCGC25-00000017.
   */
  private async esComprobanteRetencionISD(comprobanteId: string): Promise<boolean> {
    const result = await this.db.query(
      `SELECT 1 FROM comprobante_retenciones cr
       JOIN catalogo_retenciones cat ON cr.codigo = cat.codigo
       WHERE cr.comprobante_id = $1 AND cat.tipo = 'ISD' AND cat.activo = true
       LIMIT 1`,
      [comprobanteId],
    );
    return result.rows.length > 0;
  }

  // ==========================================
  // ANULACIÓN MASIVA (#8)
  // ==========================================

  /**
   * Anula múltiples comprobantes en lote.
   * Aplica las mismas validaciones que anularComprobante individualmente.
   */
  async anularMasivamente(
    clavesAcceso: string[],
  ): Promise<{
    procesados: number;
    anulados: number;
    errores: number;
    detalle: Array<{ claveAcceso: string; estado: string; error?: string }>;
  }> {
    const BATCH_SIZE = 100;
    let procesados = 0;
    let anulados = 0;
    let errores = 0;
    const detalle: Array<{ claveAcceso: string; estado: string; error?: string }> = [];

    for (let i = 0; i < clavesAcceso.length; i += BATCH_SIZE) {
      const batch = clavesAcceso.slice(i, i + BATCH_SIZE);

      for (const claveAcceso of batch) {
        try {
          await this.anularComprobante(claveAcceso);
          detalle.push({ claveAcceso, estado: 'ANULADO' });
          anulados++;
        } catch (error) {
          detalle.push({
            claveAcceso,
            estado: 'ERROR',
            error: (error as Error).message,
          });
          errores++;
        }
        procesados++;
      }

      this.logger.log(
        `Anulación masiva: ${procesados}/${clavesAcceso.length} procesados`,
      );
    }

    this.logger.log(
      `Anulación masiva completada: ${procesados} procesados, ${anulados} anulados, ${errores} errores`,
    );

    return { procesados, anulados, errores, detalle };
  }
}
