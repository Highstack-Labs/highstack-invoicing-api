import type { TenantScope } from '../../../common/tenant/tenant-context';
import type {
  EmisionOpciones,
  ReferenciaExterna,
} from '../services/emision.helpers';
import type {
  CreateFacturaDto,
  CreateGuiaRemisionDto,
  CreateNotaCreditoDto,
  CreateNotaDebitoDto,
  CreateRetencionDto,
} from '../dto';

export type TipoEmisionJob =
  | 'FACTURA'
  | 'NOTA_CREDITO'
  | 'NOTA_DEBITO'
  | 'RETENCION'
  | 'GUIA_REMISION';

export interface OpcionesEmision extends EmisionOpciones {
  /** Reserva que el worker debe actualizar cuando la emisión es asíncrona. */
  idempotencia?: { clave: string };
}

export interface SriEmisionJob {
  tipo: TipoEmisionJob;
  dto:
    | CreateFacturaDto
    | CreateNotaCreditoDto
    | CreateNotaDebitoDto
    | CreateRetencionDto
    | CreateGuiaRemisionDto;
  /** Tenant propietario del trabajo. Sin él, el job se descarta. */
  scope: TenantScope;
  referencia?: ReferenciaExterna;
  idempotencia?: { clave: string };
  /** Lo escribe el worker justo antes de enviar al SRI. */
  claveEnviada?: string;
}
