import { Injectable, Logger, BadRequestException, Optional } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { PoolClient } from 'pg';
import { Decimal } from 'decimal.js';
import { ClaveAccesoService } from './clave-acceso.service';
import { XmlBuilderService } from './xml-builder.service';
import { XmlSignerService } from './xml-signer.service';
import { SriSoapClient } from './sri-soap.client';
import { SriRepositoryService } from './sri-repository.service';
import { XmlStorageService } from './xml-storage.service';
import { SriBaseService } from './sri-base.service';
import { ContribuyenteCatastroService } from './contribuyente-catastro.service';
import { CreateFacturaDto, FacturaResponseDto } from '../dto';
import {
  EmisionOpciones,
  ESTADOS_RECHAZO,
  camposReferencia,
  contextoEvento,
  resultadoSinRespuesta,
  usarSecuencialManual,
} from './emision.helpers';
import type { EmisorRecord } from '../interfaces/repository.interface';
import {
  Factura,
  InfoTributaria,
  InfoFactura,
  DetalleFactura,
  TotalImpuesto,
  SriOperationResult,
} from '../interfaces';
import { TipoComprobante, Ambiente, TipoEmision } from '../constants';

@Injectable()
export class FacturaService {
  private readonly logger = new Logger(FacturaService.name);

  constructor(
    private readonly claveAccesoService: ClaveAccesoService,
    private readonly xmlBuilderService: XmlBuilderService,
    private readonly xmlSignerService: XmlSignerService,
    private readonly sriSoapClient: SriSoapClient,
    private readonly repository: SriRepositoryService,
    private readonly xmlStorage: XmlStorageService,
    private readonly base: SriBaseService,
    private readonly eventEmitter: EventEmitter2,
    @Optional()
    private readonly catastroService?: ContribuyenteCatastroService,
  ) {}

  /**
   * Emite una factura electrónica completa: valida, genera XML, firma, envía al SRI y persiste
   * Patrón de 3 fases — nunca bloquea el pool de DB durante la llamada SOAP al SRI
   */
  async emitirFactura(
    dto: CreateFacturaDto,
    opciones: EmisionOpciones = {},
  ): Promise<FacturaResponseDto> {
    this.logger.log('Iniciando emisión de factura electrónica');

    try {
      // ========== PARALLEL BLOCK: Validaciones + Búsqueda Emisor ==========
      // Validación síncrona (no bloquea)
      this.base.validarIdentificacion(
        dto.comprador.tipoIdentificacion,
        dto.comprador.identificacion,
        'comprador',
      );

      // Ejecutar validaciones de catálogo, consulta de catastro SRI Y búsqueda de emisor en paralelo
      const [, , , emisor, catastroComprador] = await Promise.all([
        this.base.validarTipoIdentificacionCatalogo(
          dto.comprador.tipoIdentificacion,
        ),
        this.base.validarImpuestosDetalles(dto.detalles),
        dto.pagos && dto.pagos.length > 0
          ? this.base.validarFormasPagoCatalogo(dto.pagos)
          : Promise.resolve(),
        this.repository.findEmisorByRuc(dto.emisor.ruc),
        this.catastroService
          ? this.catastroService.validarCompradorEnEmision(
              dto.comprador.tipoIdentificacion,
              dto.comprador.identificacion,
            )
          : Promise.resolve(null),
      ]);

      // Si el catastro SRI devolvió la razón social oficial y el comprador no la especificó o puso un placeholder, sincronizarla
      if (
        catastroComprador?.razonSocial &&
        (!dto.comprador.razonSocial || !dto.comprador.razonSocial.trim())
      ) {
        dto.comprador.razonSocial = catastroComprador.razonSocial;
      }

      // Variables de configuración
      const ambiente = dto.ambiente || this.base.getDefaultAmbiente();
      const tipoEmision = dto.tipoEmision || TipoEmision.NORMAL;
      const [day, month, year] = dto.fechaEmision.split('/');
      const fechaEmision = new Date(
        parseInt(year),
        parseInt(month) - 1,
        parseInt(day),
      );

      // El emisor debe existir y pertenecer al tenant actual
      if (!emisor) {
        throw new BadRequestException(
          `No existe un emisor activo con RUC ${dto.emisor.ruc}`,
        );
      }

      // Buscar punto de emisión
      const puntoEmisionInfo = await this.repository.findPuntoEmision(
        emisor.id,
        dto.emisor.establecimiento,
        dto.emisor.puntoEmision,
      );
      // Sin punto de emisión no se podría registrar el comprobante: no se envía
      if (!puntoEmisionInfo) {
        throw new BadRequestException(
          `Punto de emisión ${dto.emisor.establecimiento}-${dto.emisor.puntoEmision} no encontrado para emisor ${dto.emisor.ruc}`,
        );
      }

      // ─── FASE 1: Transacción corta (~5ms) — Solo reservar secuencial ───
      let secuencial: string;
      if (dto.secuencial) {
        secuencial = await usarSecuencialManual(this.repository, {
          puntoEmisionId: puntoEmisionInfo.punto_emision_id,
          tipoComprobante: TipoComprobante.FACTURA,
          ambiente,
          secuencial: dto.secuencial,
        });
      } else {
        secuencial = await this.repository.executeInTransaction(
          async (client) => {
            return this.repository.getNextSecuencial(
              puntoEmisionInfo.punto_emision_id,
              TipoComprobante.FACTURA,
              client,
            );
          },
        );
      }

      // ─── FASE 2: Fuera de transacción — Firma + Envío al SRI ───
      // Sin conexión de DB abierta. El pool queda libre para otros usuarios.
      const claveAcceso = this.claveAccesoService.generate({
        fechaEmision,
        tipoComprobante: TipoComprobante.FACTURA,
        ruc: dto.emisor.ruc,
        ambiente,
        establecimiento: dto.emisor.establecimiento,
        puntoEmision: dto.emisor.puntoEmision,
        secuencial,
        tipoEmision,
      });

      const factura = await this.buildFacturaFromDto(
        dto,
        claveAcceso,
        secuencial,
        ambiente,
        tipoEmision,
      );
      const xml = this.xmlBuilderService.buildFactura(factura);

      // Verificar certificado
      if (
        !emisor.certificado_nombre ||
        !emisor.certificado_password_encrypted
      ) {
        throw new BadRequestException(
          `El emisor con RUC ${dto.emisor.ruc} no tiene certificado digital configurado. ` +
            'Use el endpoint POST /certificates/upload-cert con el RUC para vincular un certificado P12.',
        );
      }

      // Firmar XML
      const xmlFirmado = await this.xmlSignerService.signXmlForEmisor(
        xml,
        dto.emisor.ruc,
      );

      const persistir = (resultadoSri: SriOperationResult) =>
        this.repository.executeInTransaction(async (client) => {
          await this.persistirFactura(
            dto,
            factura,
            emisor,
            puntoEmisionInfo.punto_emision_id,
            claveAcceso,
            secuencial,
            ambiente,
            tipoEmision,
            xml,
            xmlFirmado,
            resultadoSri,
            client,
            opciones,
          );
        });

      await opciones.antesDeEnviar?.(claveAcceso);

      // Enviar y autorizar en SRI (puede tardar 2-10 segundos — sin bloquear DB)
      let resultado: SriOperationResult;
      try {
        resultado = await this.sriSoapClient.enviarYAutorizar(
          xmlFirmado,
          claveAcceso,
        );
      } catch (error) {
        // El SRI no respondió — guardar como PENDIENTE para reintento posterior
        try {
          await persistir(resultadoSinRespuesta(claveAcceso, error));
        } catch (persistError) {
          this.logger.error(
            `No se pudo registrar ${claveAcceso} como PENDIENTE: ${(persistError as Error).message}`,
          );
        }
        throw error;
      }

      // ─── FASE 3: Transacción corta (~5ms) — Solo persistir resultado ───
      await persistir(resultado);

      // 4. Emitir eventos para Webhooks
      if (resultado.success || resultado.estado === 'AUTORIZADO') {
        this.eventEmitter.emit('comprobante.autorizado', {
          ...contextoEvento(emisor, opciones.referencia),
          claveAcceso,
          tipoComprobante: TipoComprobante.FACTURA,
          secuencial,
          fechaAutorizacion: resultado.fechaAutorizacion,
          numeroAutorizacion: resultado.numeroAutorizacion,
        });
      } else if (ESTADOS_RECHAZO.includes(resultado.estado)) {
        this.eventEmitter.emit('comprobante.rechazado', {
          ...contextoEvento(emisor, opciones.referencia),
          claveAcceso,
          tipoComprobante: TipoComprobante.FACTURA,
          estado: resultado.estado,
          mensajes: resultado.mensajes,
        });
      }

      return this.mapResultToResponse(resultado);
    } catch (error) {
      this.logger.error(`Error al emitir factura: ${(error as Error).message}`);
      throw error;
    }
  }

  /**
   * Genera XML preview de factura sin firmar ni enviar
   */
  async generarXmlPreview(dto: CreateFacturaDto): Promise<string> {
    if (!dto.secuencial) {
      throw new BadRequestException(
        'Para preview, el secuencial es obligatorio',
      );
    }
    const secuencial = dto.secuencial.padStart(9, '0');

    const ambiente = dto.ambiente || this.base.getDefaultAmbiente();
    const tipoEmision = dto.tipoEmision || TipoEmision.NORMAL;

    const [day, month, year] = dto.fechaEmision.split('/');
    const fechaEmision = new Date(
      parseInt(year),
      parseInt(month) - 1,
      parseInt(day),
    );

    const claveAcceso = this.claveAccesoService.generate({
      fechaEmision,
      tipoComprobante: TipoComprobante.FACTURA,
      ruc: dto.emisor.ruc,
      ambiente,
      establecimiento: dto.emisor.establecimiento,
      puntoEmision: dto.emisor.puntoEmision,
      secuencial,
      tipoEmision,
    });

    const factura = await this.buildFacturaFromDto(
      dto,
      claveAcceso,
      secuencial,
      ambiente,
      tipoEmision,
    );
    return this.xmlBuilderService.buildFactura(factura);
  }

  /**
   * Genera XML firmado para debugging sin enviarlo al SRI
   */
  async generarFacturaFirmadaDebug(dto: CreateFacturaDto): Promise<{
    claveAcceso: string;
    xmlSinFirma: string;
    xmlFirmado: string;
  }> {
    this.logger.log('Generando factura firmada para debug');

    if (!dto.secuencial) {
      throw new BadRequestException('Para debug, el secuencial es obligatorio');
    }
    const secuencial = dto.secuencial.padStart(9, '0');

    const ambiente = dto.ambiente || this.base.getDefaultAmbiente();
    const tipoEmision = dto.tipoEmision || TipoEmision.NORMAL;

    const [day, month, year] = dto.fechaEmision.split('/');
    const fechaEmision = new Date(
      parseInt(year),
      parseInt(month) - 1,
      parseInt(day),
    );

    const claveAcceso = this.claveAccesoService.generate({
      fechaEmision,
      tipoComprobante: TipoComprobante.FACTURA,
      ruc: dto.emisor.ruc,
      ambiente,
      establecimiento: dto.emisor.establecimiento,
      puntoEmision: dto.emisor.puntoEmision,
      secuencial,
      tipoEmision,
    });

    const factura = await this.buildFacturaFromDto(
      dto,
      claveAcceso,
      secuencial,
      ambiente,
      tipoEmision,
    );
    const xmlSinFirma = this.xmlBuilderService.buildFactura(factura);

    // Debug method - use emisor certificate from DB
    const xmlFirmado = await this.xmlSignerService.signXmlForEmisor(
      xmlSinFirma,
      dto.emisor.ruc,
    );

    return {
      claveAcceso,
      xmlSinFirma,
      xmlFirmado,
    };
  }

  /**
   * Persists factura and all related data to database
   */
  private async persistirFactura(
    dto: CreateFacturaDto,
    factura: Factura,
    emisor: EmisorRecord,
    puntoEmisionId: string,
    claveAcceso: string,
    secuencial: string,
    ambiente: string,
    tipoEmision: string,
    xmlSinFirma: string,
    xmlFirmado: string,
    resultado: SriOperationResult,
    client: PoolClient,
    opciones: EmisionOpciones,
  ): Promise<void> {
    try {
      // 1. Create main comprobante record
      const comprobante = await this.repository.createComprobante(
        {
          emisor_id: emisor.id,
          ...camposReferencia(opciones.referencia),
          punto_emision_id: puntoEmisionId,
          tipo_comprobante: TipoComprobante.FACTURA,
          ambiente,
          tipo_emision: tipoEmision,
          secuencial: secuencial,
          clave_acceso: claveAcceso,
          fecha_emision: dto.fechaEmision.split('/').reverse().join('-'),
          estado: resultado.success ? 'AUTORIZADO' : resultado.estado,
          estado_sri: resultado.estado,
          fecha_autorizacion: resultado.fechaAutorizacion,
          numero_autorizacion: resultado.numeroAutorizacion || claveAcceso,
          total_sin_impuestos: factura.infoFactura.totalSinImpuestos,
          total_descuento: factura.infoFactura.totalDescuento,
          importe_total: factura.infoFactura.importeTotal,
          propina: factura.infoFactura.propina,
          moneda: factura.infoFactura.moneda,
          receptor_tipo_identificacion: dto.comprador.tipoIdentificacion,
          receptor_identificacion: dto.comprador.identificacion,
          receptor_razon_social: dto.comprador.razonSocial,
          receptor_direccion: dto.comprador.direccion,
          receptor_email: dto.comprador.email,
          receptor_telefono: dto.comprador.telefono,
          guia_remision: dto.guiaRemision,
        },
        client,
      );

      this.logger.log(`Comprobante creado con ID: ${comprobante.id}`);

      // 2. Create detalles and their impuestos
      for (let i = 0; i < factura.detalles.length; i++) {
        const det = factura.detalles[i];
        const detalleRecords = await this.repository.createDetalles(
          [
            {
              comprobante_id: comprobante.id!,
              codigo_principal: det.codigoPrincipal,
              codigo_auxiliar: det.codigoAuxiliar,
              descripcion: det.descripcion,
              unidad_medida: det.unidadMedida,
              cantidad: det.cantidad,
              precio_unitario: det.precioUnitario,
              descuento: det.descuento,
              precio_total_sin_impuesto: det.precioTotalSinImpuesto,
              orden: i,
            },
          ],
          client,
        );

        const detalleId = detalleRecords[0].id!;

        // Create impuestos for this detalle
        if (det.impuestos && det.impuestos.length > 0) {
          await this.repository.createImpuestos(
            det.impuestos.map((imp) => ({
              comprobante_detalle_id: detalleId,
              codigo: imp.codigo,
              codigo_porcentaje: imp.codigoPorcentaje,
              tarifa: imp.tarifa,
              base_imponible: imp.baseImponible,
              valor: imp.valor,
            })),
            client,
          );
        }

        // Create detalles adicionales
        if (det.detallesAdicionales && det.detallesAdicionales.length > 0) {
          await this.repository.createDetallesAdicionales(
            det.detallesAdicionales.map((da) => ({
              comprobante_detalle_id: detalleId,
              nombre: da.nombre,
              valor: da.valor,
            })),
            client,
          );
        }
      }

      // 3. Create totales (totalConImpuestos)
      if (factura.infoFactura.totalConImpuestos) {
        await this.repository.createTotales(
          factura.infoFactura.totalConImpuestos.map((tot) => ({
            comprobante_id: comprobante.id!,
            codigo: tot.codigo,
            codigo_porcentaje: tot.codigoPorcentaje,
            descuento_adicional: tot.descuentoAdicional,
            base_imponible: tot.baseImponible,
            tarifa: tot.tarifa,
            valor: tot.valor,
            valor_devolucion_iva: tot.valorDevolucionIva,
          })),
          client,
        );
      }

      // 4. Create pagos
      if (factura.infoFactura.pagos) {
        await this.repository.createPagos(
          factura.infoFactura.pagos.map((pago) => ({
            comprobante_id: comprobante.id!,
            forma_pago: pago.formaPago,
            total: pago.total,
            plazo: pago.plazo,
            unidad_tiempo: pago.unidadTiempo,
          })),
          client,
        );
      }

      // 5. Save signed XML always (needed for retry), authorized only if authorized
      const fechaEmision = new Date(
        parseInt(dto.fechaEmision.split('/')[2]),
        parseInt(dto.fechaEmision.split('/')[1]) - 1,
        parseInt(dto.fechaEmision.split('/')[0]),
      );
      const xmlPaths = this.xmlStorage.saveAllXmls(
        dto.emisor.ruc,
        claveAcceso,
        fechaEmision,
        undefined, // sin_firma - not needed
        xmlFirmado, // firmado - always save for retry
        resultado.xmlAutorizado, // autorizado - only if success
      );
      await this.repository.saveXml(
        {
          comprobante_id: comprobante.id!,
          xml_firmado_path: xmlPaths.firmadoPath,
          xml_autorizado_path: xmlPaths.autorizadoPath,
        },
        client,
      );

      // 6. Create info adicional
      if (factura.infoAdicional && factura.infoAdicional.length > 0) {
        await this.repository.createInfoAdicional(
          factura.infoAdicional.map((info) => ({
            comprobante_id: comprobante.id!,
            nombre: info.nombre,
            valor: info.valor,
          })),
          client,
        );
      }

      this.logger.log(`Factura ${claveAcceso} persistida correctamente`);
    } catch (error) {
      this.logger.error(
        `CRÍTICO: Factura ${claveAcceso} autorizada por SRI pero NO persistida: ${(error as Error).message}`,
      );

      // Emitir evento de alerta para reconciliación posterior
      this.eventEmitter.emit('comprobante.persistencia_fallida', {
        ...contextoEvento(emisor, opciones.referencia),
        claveAcceso,
        emisorRuc: dto.emisor.ruc,
        tipoComprobante: TipoComprobante.FACTURA,
        error: (error as Error).message,
        timestamp: new Date(),
      });
      throw error;
    }
  }

  /**
   * Construye objeto Factura a partir del DTO
   */
  private async buildFacturaFromDto(
    dto: CreateFacturaDto,
    claveAcceso: string,
    secuencial: string,
    ambiente: Ambiente,
    tipoEmision: TipoEmision,
  ): Promise<Factura> {
    const detalles = this.buildDetalles(dto.detalles);
    const {
      totalSinImpuestos,
      totalDescuento,
      totalConImpuestos,
      importeTotal,
    } = this.calculateTotales(detalles);

    const infoTributaria: InfoTributaria = {
      ambiente,
      tipoEmision,
      razonSocial: dto.emisor.razonSocial,
      nombreComercial: dto.emisor.nombreComercial,
      ruc: dto.emisor.ruc,
      claveAcceso,
      codDoc: TipoComprobante.FACTURA,
      estab: dto.emisor.establecimiento.padStart(3, '0'),
      ptoEmi: dto.emisor.puntoEmision.padStart(3, '0'),
      secuencial: secuencial.padStart(9, '0'),
      dirMatriz: dto.emisor.dirMatriz,
      agenteRetencion: dto.emisor.agenteRetencion,
      contribuyenteRimpe: dto.emisor.contribuyenteRimpe,
    };

    const infoFactura: InfoFactura = {
      fechaEmision: dto.fechaEmision,
      dirEstablecimiento: dto.emisor.dirEstablecimiento,
      contribuyenteEspecial: dto.emisor.contribuyenteEspecial,
      obligadoContabilidad: dto.emisor.obligadoContabilidad,
      tipoIdentificacionComprador: dto.comprador.tipoIdentificacion,
      guiaRemision: dto.guiaRemision,
      razonSocialComprador: dto.comprador.razonSocial,
      identificacionComprador: dto.comprador.identificacion,
      direccionComprador: dto.comprador.direccion,
      totalSinImpuestos,
      totalDescuento,
      totalConImpuestos,
      importeTotal,
      moneda: 'DOLAR',
      pagos: dto.pagos.map((p) => ({
        formaPago: p.formaPago,
        total: p.total,
        plazo: p.plazo,
        unidadTiempo: p.unidadTiempo,
      })),
    };

    const factura: Factura = {
      infoTributaria,
      infoFactura,
      detalles,
    };

    const infoAdicional: any[] = [];

    if (dto.comprador.email) {
      infoAdicional.push({ nombre: 'email', valor: dto.comprador.email });
    }
    if (dto.comprador.telefono) {
      infoAdicional.push({ nombre: 'telefono', valor: dto.comprador.telefono });
    }
    if (dto.comprador.direccion) {
      infoAdicional.push({
        nombre: 'direccion',
        valor: dto.comprador.direccion,
      });
    }

    if (dto.infoAdicional) {
      infoAdicional.push(...dto.infoAdicional);
    }

    // Resolución NAC-DGERCGC26-00000027: RUC del proveedor del sistema
    const infoAdicionalFinal = await this.base.injectProveedorRucInfoAdicional(infoAdicional);

    if (infoAdicionalFinal.length > 0) {
      factura.infoAdicional = infoAdicionalFinal;
    }

    return factura;
  }

  private buildDetalles(
    dtoDetalles: CreateFacturaDto['detalles'],
  ): DetalleFactura[] {
    return dtoDetalles.map((d) => {
      const subtotal = d.cantidad * d.precioUnitario;
      if (d.descuento > subtotal) {
        throw new BadRequestException(
          `Descuento (${d.descuento}) no puede ser mayor al subtotal del detalle (${subtotal})`,
        );
      }
      const precioTotalSinImpuesto = subtotal - d.descuento;

      return {
        codigoPrincipal: d.codigoPrincipal,
        codigoAuxiliar: d.codigoAuxiliar,
        descripcion: d.descripcion,
        unidadMedida: d.unidadMedida,
        cantidad: d.cantidad,
        precioUnitario: d.precioUnitario,
        descuento: d.descuento,
        precioTotalSinImpuesto,
        detallesAdicionales: d.detallesAdicionales,
        impuestos: d.impuestos.map((imp) => ({
          codigo: imp.codigo,
          codigoPorcentaje: imp.codigoPorcentaje,
          tarifa: imp.tarifa,
          baseImponible: imp.baseImponible,
          valor: imp.valor,
        })),
      };
    });
  }

  private calculateTotales(detalles: DetalleFactura[]): {
    totalSinImpuestos: number;
    totalDescuento: number;
    totalConImpuestos: TotalImpuesto[];
    importeTotal: number;
  } {
    let totalSinImpuestos = new Decimal(0);
    let totalDescuento = new Decimal(0);
    const impuestosMap = new Map<
      string,
      {
        codigo: string;
        codigoPorcentaje: string;
        tarifa: number;
        baseImponible: Decimal;
        valor: Decimal;
      }
    >();

    detalles.forEach((detalle) => {
      totalSinImpuestos = totalSinImpuestos.plus(
        new Decimal(detalle.precioTotalSinImpuesto),
      );
      totalDescuento = totalDescuento.plus(new Decimal(detalle.descuento));

      detalle.impuestos.forEach((imp) => {
        const key = `${imp.codigo}-${imp.codigoPorcentaje}`;
        const existing = impuestosMap.get(key);

        if (existing) {
          existing.baseImponible = existing.baseImponible.plus(
            new Decimal(imp.baseImponible),
          );
          existing.valor = existing.valor.plus(new Decimal(imp.valor));
        } else {
          impuestosMap.set(key, {
            codigo: imp.codigo,
            codigoPorcentaje: imp.codigoPorcentaje,
            tarifa: imp.tarifa,
            baseImponible: new Decimal(imp.baseImponible),
            valor: new Decimal(imp.valor),
          });
        }
      });
    });

    const totalConImpuestos: TotalImpuesto[] = Array.from(
      impuestosMap.values(),
    ).map((imp) => ({
      ...imp,
      baseImponible: imp.baseImponible.toDecimalPlaces(2).toNumber(),
      valor: imp.valor.toDecimalPlaces(2).toNumber(),
    }));

    const totalImpuestos = totalConImpuestos.reduce(
      (sum, imp) => sum.plus(new Decimal(imp.valor)),
      new Decimal(0),
    );
    const importeTotal = totalSinImpuestos.plus(totalImpuestos);

    return {
      totalSinImpuestos: totalSinImpuestos.toDecimalPlaces(2).toNumber(),
      totalDescuento: totalDescuento.toDecimalPlaces(2).toNumber(),
      totalConImpuestos,
      importeTotal: importeTotal.toDecimalPlaces(2).toNumber(),
    };
  }

  mapResultToResponse(result: SriOperationResult): FacturaResponseDto {
    return {
      success: result.success,
      claveAcceso: result.claveAcceso,
      estado: result.estado,
      fechaAutorizacion: result.fechaAutorizacion,
      numeroAutorizacion: result.numeroAutorizacion,
      xmlAutorizado: result.xmlAutorizado,
      mensajes: result.mensajes,
    };
  }
}
