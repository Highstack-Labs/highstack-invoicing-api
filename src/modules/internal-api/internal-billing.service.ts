import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { IdempotencyService } from '../../common/idempotency/idempotency.service';
import { EmisoresService } from '../emisores/emisores.service';
import { EmisorResponseDto } from '../emisores/dto';
import { PuntosEmisionService } from '../puntos-emision/puntos-emision.service';
import { PuntoEmisionResponseDto } from '../puntos-emision/dto';
import { SriService } from '../sri/sri.service';
import { RideService } from '../sri/services/ride.service';
import { SriRepositoryService } from '../sri/services/sri-repository.service';
import type { OpcionesEmision } from '../sri/processors/sri-emision.job';
import type {
  CreateFacturaDto,
  CreateNotaCreditoDto,
  EmisorDto,
} from '../sri/dto';
import { QueryComprobantesDto } from '../sri/dto/query-comprobantes.dto';
import { Ambiente, TipoComprobante } from '../sri/constants';
import {
  InternalEmisionDto,
  InternalFacturaDto,
  InternalNotaCreditoDto,
  InternalSincronizarDto,
} from './dto/internal.dto';

export interface ResultadoEmision {
  /**
   * - `creado`: el SRI respondió.
   * - `repetido`: la petición ya se había procesado; no se emitió de nuevo.
   * - `pendiente`: en cola, o enviado sin respuesta definitiva.
   */
  situacion: 'creado' | 'repetido' | 'pendiente';
  resultado: Record<string, unknown>;
}

const CLAVE_IDEMPOTENCIA = /^[A-Za-z0-9._:-]{8,128}$/;

/** Emisión y consulta de comprobantes para el sistema clínico. */
@Injectable()
export class InternalBillingService {
  private readonly logger = new Logger(InternalBillingService.name);

  constructor(
    private readonly idempotency: IdempotencyService,
    private readonly emisores: EmisoresService,
    private readonly puntos: PuntosEmisionService,
    private readonly sri: SriService,
    private readonly repository: SriRepositoryService,
    private readonly ride: RideService,
  ) {}

  emitirFactura(
    tenantId: string,
    clave: string | undefined,
    body: InternalFacturaDto,
  ): Promise<ResultadoEmision> {
    return this.emitir(
      tenantId,
      clave,
      body,
      TipoComprobante.FACTURA,
      async (comun, opciones) => {
        const dto: CreateFacturaDto = {
          ...comun,
          detalles: body.detalles,
          pagos: body.pagos,
          guiaRemision: body.guiaRemision,
        };
        return this.sri.emitirFactura(dto, opciones);
      },
    );
  }

  emitirNotaCredito(
    tenantId: string,
    clave: string | undefined,
    body: InternalNotaCreditoDto,
  ): Promise<ResultadoEmision> {
    return this.emitir(
      tenantId,
      clave,
      body,
      TipoComprobante.NOTA_CREDITO,
      async (comun, opciones) => {
        const dto: CreateNotaCreditoDto = {
          ...comun,
          codDocModificado: body.codDocModificado,
          numDocModificado: body.numDocModificado,
          fechaEmisionDocSustento: body.fechaEmisionDocSustento,
          motivo: body.motivo,
          detalles: body.detalles,
        };
        return this.sri.emitirNotaCredito(dto, opciones);
      },
    );
  }

  listar(query: QueryComprobantesDto) {
    return this.sri.listarComprobantes(query);
  }

  async obtener(claveAcceso: string): Promise<Record<string, unknown>> {
    const comprobante = (await this.sri.obtenerComprobante(
      claveAcceso,
    )) as Record<string, unknown> | null;
    if (!comprobante) throw this.noEncontrado(claveAcceso);
    return comprobante;
  }

  async obtenerXml(claveAcceso: string): Promise<string> {
    const xml = await this.sri.obtenerXmlAutorizado(claveAcceso);
    if (!xml) {
      throw new NotFoundException(`XML para ${claveAcceso} no disponible`);
    }
    return xml;
  }

  obtenerRide(claveAcceso: string): Promise<Buffer> {
    return this.ride.generarRide(claveAcceso);
  }

  async porReferencia(tipo: string, id: string) {
    const filas = await this.repository.findComprobantesPorReferencia(tipo, id);
    return filas.map((c) => ({
      claveAcceso: c.clave_acceso,
      tipoComprobante: c.tipo_comprobante,
      secuencial: c.secuencial,
      estado: c.estado,
      fechaEmision: c.fecha_emision,
      numeroAutorizacion: c.numero_autorizacion,
      fechaAutorizacion: c.fecha_autorizacion,
      total:
        c.importe_total === undefined ? undefined : Number(c.importe_total),
    }));
  }

  async reintentar(claveAcceso: string) {
    await this.requerir(claveAcceso);
    return this.sri.reintentarComprobante(claveAcceso);
  }

  async anular(claveAcceso: string) {
    await this.requerir(claveAcceso);
    return this.sri.anularComprobante(claveAcceso);
  }

  async sincronizar(tenantId: string, dto: InternalSincronizarDto) {
    if (dto.rucEmisor) await this.resolverEmisor(tenantId, dto.rucEmisor);
    return this.sri.sincronizarConSri({
      rucEmisor: dto.rucEmisor,
      reintentar: dto.reintentar,
      limite: dto.limite,
    });
  }

  // ───────────────────────────── internos ─────────────────────────────

  private async emitir(
    tenantId: string,
    clave: string | undefined,
    body: InternalEmisionDto,
    tipo: TipoComprobante,
    enviar: (
      comun: Pick<
        CreateFacturaDto,
        'ambiente' | 'fechaEmision' | 'emisor' | 'comprador' | 'infoAdicional'
      >,
      opciones: OpcionesEmision,
    ) => Promise<unknown>,
  ): Promise<ResultadoEmision> {
    if (!clave || !CLAVE_IDEMPOTENCIA.test(clave)) {
      throw new BadRequestException(
        'La cabecera Idempotency-Key es obligatoria (8 a 128 caracteres: letras, números, . _ : -)',
      );
    }
    const { referencia } = body;

    const reserva = await this.idempotency.reservar({
      tenantId,
      clave,
      operacion: tipo,
      payload: body,
      referencia: `${tipo}:${referencia.tipo}:${referencia.id}`,
    });
    if (reserva.tipo === 'repetida') {
      return {
        situacion: 'repetido',
        resultado: await this.estadoActual(
          reserva.claveAcceso,
          reserva.respuesta,
        ),
      };
    }

    let claveEnviada: string | undefined;
    let respuesta: Record<string, unknown>;
    try {
      await this.rechazarReferenciaYaFacturada(referencia, tipo);
      const comun = await this.armarComun(tenantId, body);
      respuesta = (await enviar(comun, {
        referencia: { tipo: referencia.tipo, id: referencia.id },
        idempotencia: { clave },
        antesDeEnviar: async (claveAcceso) => {
          await this.idempotency.marcarEnvio(tenantId, clave, claveAcceso);
          claveEnviada = claveAcceso;
        },
      })) as Record<string, unknown>;
    } catch (error) {
      await this.registrar(() => this.idempotency.fallar(tenantId, clave));
      if (!claveEnviada) throw error;
      // Ya salió hacia el SRI: se informa la clave para consultar, no reemitir.
      this.logger.error(
        `Emisión ${claveEnviada} sin resultado: ${(error as Error).message}`,
      );
      return {
        situacion: 'pendiente',
        resultado: await this.estadoActual(claveEnviada, null),
      };
    }

    const encolado = typeof respuesta.jobId === 'string';
    await this.registrar(() =>
      this.idempotency.completar(tenantId, clave, respuesta, {
        soloSiEnProceso: encolado,
      }),
    );
    return {
      situacion: encolado ? 'pendiente' : 'creado',
      resultado: respuesta,
    };
  }

  /** Estado vigente del comprobante; si no está registrado, lo guardado. */
  private async estadoActual(
    claveAcceso: string | null,
    respuesta: unknown,
  ): Promise<Record<string, unknown>> {
    const comprobante = claveAcceso
      ? await this.repository.findComprobanteByClaveAcceso(claveAcceso)
      : null;
    if (comprobante) {
      return {
        success: comprobante.estado === 'AUTORIZADO',
        claveAcceso,
        estado: comprobante.estado,
        fechaAutorizacion: comprobante.fecha_autorizacion,
        numeroAutorizacion: comprobante.numero_autorizacion,
      };
    }
    if (respuesta) return respuesta as Record<string, unknown>;
    return { success: false, claveAcceso, estado: 'INCIERTO' };
  }

  private async rechazarReferenciaYaFacturada(
    referencia: { tipo: string; id: string },
    tipo: TipoComprobante,
  ): Promise<void> {
    const vigente = (
      await this.repository.findComprobantesPorReferencia(
        referencia.tipo,
        referencia.id,
      )
    ).find(
      (c) =>
        c.tipo_comprobante === String(tipo) &&
        !SriRepositoryService.ESTADOS_LIBERADOS.includes(c.estado),
    );
    if (vigente) {
      throw new ConflictException({
        message: 'Ya existe un comprobante vigente para esta referencia',
        claveAcceso: vigente.clave_acceso,
        estado: vigente.estado,
      });
    }
  }

  /** Completa emisor, punto y ambiente con la configuración del tenant. */
  private async armarComun(tenantId: string, body: InternalEmisionDto) {
    const emisor = await this.resolverEmisor(tenantId, body.rucEmisor);
    const punto = await this.resolverPunto(emisor, body);

    const dtoEmisor: EmisorDto = {
      ruc: emisor.ruc,
      razonSocial: emisor.razonSocial,
      nombreComercial: emisor.nombreComercial || undefined,
      dirMatriz: emisor.direccionMatriz,
      dirEstablecimiento: punto.direccion || undefined,
      establecimiento: punto.establecimiento,
      puntoEmision: punto.puntoEmision,
      obligadoContabilidad: emisor.obligadoContabilidad ? 'SI' : 'NO',
      contribuyenteEspecial: emisor.contribuyenteEspecial || undefined,
      agenteRetencion: emisor.agenteRetencion || undefined,
      contribuyenteRimpe: emisor.contribuyenteRimpe
        ? 'CONTRIBUYENTE RÉGIMEN RIMPE'
        : undefined,
    };

    return {
      ambiente: this.ambienteDe(emisor),
      fechaEmision: body.fechaEmision,
      emisor: dtoEmisor,
      // Copia: la emisión puede completar datos del comprador
      comprador: { ...body.comprador },
      infoAdicional: body.infoAdicional,
    };
  }

  private async resolverEmisor(
    tenantId: string,
    ruc?: string,
  ): Promise<EmisorResponseDto> {
    const activos = await this.emisores.findByTenantId(tenantId);
    if (ruc) {
      const emisor = activos.find((e) => e.ruc === ruc);
      if (!emisor) {
        throw new NotFoundException(`No existe un emisor con RUC ${ruc}`);
      }
      return emisor;
    }
    if (activos.length === 1) return activos[0];
    throw new BadRequestException(
      activos.length === 0
        ? 'La clínica no tiene un emisor configurado'
        : 'La clínica tiene varios emisores: indique rucEmisor',
    );
  }

  private async resolverPunto(
    emisor: EmisorResponseDto,
    body: InternalEmisionDto,
  ): Promise<PuntoEmisionResponseDto> {
    const activos = (await this.puntos.findAll(emisor.id)).filter(
      (p) => p.estado === 'ACTIVO',
    );
    const candidatos = activos.filter(
      (p) =>
        (!body.establecimiento || p.establecimiento === body.establecimiento) &&
        (!body.puntoEmision || p.puntoEmision === body.puntoEmision),
    );
    if (candidatos.length === 1) return candidatos[0];
    throw new BadRequestException(
      candidatos.length === 0
        ? 'No hay un punto de emisión activo que coincida'
        : 'Hay varios puntos de emisión: indique establecimiento y puntoEmision',
    );
  }

  private ambienteDe(emisor: EmisorResponseDto): Ambiente {
    if (['2', 'produccion'].includes(emisor.ambiente)) {
      return Ambiente.PRODUCCION;
    }
    if (['1', 'pruebas'].includes(emisor.ambiente)) return Ambiente.PRUEBAS;
    throw new BadRequestException(
      `El emisor ${emisor.ruc} tiene un ambiente SRI no válido`,
    );
  }

  private async requerir(claveAcceso: string): Promise<void> {
    const comprobante =
      await this.repository.findComprobanteByClaveAcceso(claveAcceso);
    if (!comprobante) throw this.noEncontrado(claveAcceso);
  }

  private noEncontrado(claveAcceso: string): NotFoundException {
    return new NotFoundException(`Comprobante ${claveAcceso} no encontrado`);
  }

  private async registrar(accion: () => Promise<void>): Promise<void> {
    try {
      await accion();
    } catch (error) {
      this.logger.error(
        `No se pudo actualizar la idempotencia: ${(error as Error).message}`,
      );
    }
  }
}
