import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { Job, UnrecoverableError } from 'bullmq';
import { FacturaService } from '../services/factura.service';
import { NotaCreditoService } from '../services/nota-credito.service';
import { NotaDebitoService } from '../services/nota-debito.service';
import { RetencionService } from '../services/retencion.service';
import { GuiaRemisionService } from '../services/guia-remision.service';
import { TenantContext } from '../../../common/tenant/tenant-context';
import { IdempotencyService } from '../../../common/idempotency/idempotency.service';
import type { EmisionOpciones } from '../services/emision.helpers';
import type { SriEmisionJob } from './sri-emision.job';

@Processor('sri-emision')
export class SriEmisionProcessor extends WorkerHost {
  private readonly logger = new Logger(SriEmisionProcessor.name);

  constructor(
    private readonly facturaService: FacturaService,
    private readonly notaCreditoService: NotaCreditoService,
    private readonly notaDebitoService: NotaDebitoService,
    private readonly retencionService: RetencionService,
    private readonly guiaRemisionService: GuiaRemisionService,
    private readonly idempotency: IdempotencyService,
  ) {
    super();
  }

  async process(job: Job<SriEmisionJob>): Promise<any> {
    const { scope } = job.data;
    if (!scope) {
      throw new UnrecoverableError(
        'Job sin tenant: se descarta para no emitir fuera de un tenant',
      );
    }
    return TenantContext.run(scope, () => this.emitir(job));
  }

  private async emitir(job: Job<SriEmisionJob>): Promise<any> {
    const { tipo, referencia, idempotencia, scope, claveEnviada } = job.data;
    this.logger.log(
      `Procesando emisión asíncrona de ${tipo} - Job ID: ${job.id}`,
    );

    // Un intento anterior llegó a enviar (p. ej. el proceso se reinició):
    // volver a emitir crearía un segundo comprobante.
    if (claveEnviada) {
      throw new UnrecoverableError(
        `El comprobante ${claveEnviada} ya se envió al SRI; no se vuelve a emitir`,
      );
    }

    const reserva =
      idempotencia && scope.kind === 'tenant'
        ? { tenantId: scope.tenantId, clave: idempotencia.clave }
        : undefined;
    let enviado = false;

    const opciones: EmisionOpciones = {
      referencia,
      antesDeEnviar: async (claveAcceso) => {
        if (reserva) {
          await this.idempotency.marcarEnvio(
            reserva.tenantId,
            reserva.clave,
            claveAcceso,
          );
        }
        await job.updateData({ ...job.data, claveEnviada: claveAcceso });
        enviado = true;
      },
    };

    let resultado: unknown;
    try {
      resultado = await this.ejecutar(job.data, opciones);
    } catch (error: any) {
      this.logger.error(
        `Error procesando job ${job.id} de tipo ${tipo}: ${error.message}`,
        error.stack,
      );
      const ultimoIntento = job.attemptsMade + 1 >= (job.opts?.attempts ?? 1);
      if (reserva && (enviado || ultimoIntento)) {
        await this.registrar(() =>
          this.idempotency.fallar(reserva.tenantId, reserva.clave),
        );
      }
      if (enviado) {
        throw new UnrecoverableError(
          `Fallo posterior al envío al SRI, no se reintenta: ${error.message}`,
        );
      }
      throw error;
    }

    if (reserva) {
      await this.registrar(() =>
        this.idempotency.completar(reserva.tenantId, reserva.clave, resultado),
      );
    }
    return resultado;
  }

  private ejecutar(
    data: SriEmisionJob,
    opciones: EmisionOpciones,
  ): Promise<unknown> {
    const dto = data.dto as any;
    switch (data.tipo) {
      case 'FACTURA':
        return this.facturaService.emitirFactura(dto, opciones);
      case 'NOTA_CREDITO':
        return this.notaCreditoService.emitirNotaCredito(dto, opciones);
      case 'NOTA_DEBITO':
        return this.notaDebitoService.emitirNotaDebito(dto, opciones);
      case 'RETENCION':
        return this.retencionService.emitirRetencion(dto, opciones);
      case 'GUIA_REMISION':
        return this.guiaRemisionService.emitirGuiaRemision(dto, opciones);
      default:
        return Promise.reject(
          new Error(`Tipo de comprobante no soportado: ${String(data.tipo)}`),
        );
    }
  }

  /** Un fallo al anotar el estado no debe cambiar el resultado de la emisión. */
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
