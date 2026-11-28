import {
  ConflictException,
  Injectable,
  Logger,
  UnprocessableEntityException,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import { DatabaseService } from '../../database/database.service';

export interface ReservaSolicitud {
  tenantId: string;
  /** Valor de la cabecera Idempotency-Key. */
  clave: string;
  operacion: string;
  /** Cuerpo de la petición, tal como llegó. */
  payload: unknown;
  /** Origen del documento; impide emitirlo dos veces con claves distintas. */
  referencia?: string;
}

export type Reserva =
  | { tipo: 'nueva' }
  | {
      tipo: 'repetida';
      estado: 'COMPLETADO' | 'INCIERTO';
      claveAcceso: string | null;
      respuesta: unknown;
    };

interface FilaIdempotencia {
  operacion: string;
  request_hash: string;
  estado: 'EN_PROCESO' | 'COMPLETADO' | 'INCIERTO';
  clave_acceso: string | null;
  respuesta: unknown;
  caducada: boolean;
}

/** Minutos tras los que una reserva sin terminar se considera abandonada. */
const MINUTOS_ABANDONO = 15;

/** JSON estable: mismas propiedades en otro orden producen el mismo texto. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalJson(v ?? null)).join(',')}]`;
  }
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

export function hashPayload(payload: unknown): string {
  return createHash('sha256').update(canonicalJson(payload)).digest('hex');
}

/**
 * Garantiza que una emisión se envíe al SRI como máximo una vez.
 *
 * Ciclo: `reservar` → `marcarEnvio` (justo antes de llamar al SRI) →
 * `completar` o `fallar`. Si falla antes del envío la clave se libera; si falla
 * después queda INCIERTO y no se vuelve a emitir.
 */
@Injectable()
export class IdempotencyService {
  private readonly logger = new Logger(IdempotencyService.name);

  constructor(private readonly db: DatabaseService) {}

  async reservar(solicitud: ReservaSolicitud): Promise<Reserva> {
    const { tenantId, clave, operacion, referencia } = solicitud;
    const hash = hashPayload(solicitud.payload);

    if (referencia) {
      await this.liberarReferenciaRechazada(tenantId, referencia);
    }

    const insertada = await this.db.query(
      `INSERT INTO idempotencia (tenant_id, clave, operacion, request_hash, referencia)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT DO NOTHING
       RETURNING clave`,
      [tenantId, clave, operacion, hash, referencia ?? null],
    );
    if (insertada.rows.length > 0) return { tipo: 'nueva' };

    const previa = await this.db.queryOne<FilaIdempotencia>(
      `SELECT operacion, request_hash, estado, clave_acceso, respuesta,
              updated_at < now() - make_interval(mins => $3) AS caducada
       FROM idempotencia WHERE tenant_id = $1 AND clave = $2`,
      [tenantId, clave, MINUTOS_ABANDONO],
    );

    if (!previa) {
      // El choque no fue por la clave sino por la referencia.
      return this.rechazarReferenciaOcupada(tenantId, referencia);
    }

    if (previa.operacion !== operacion || previa.request_hash !== hash) {
      throw new UnprocessableEntityException(
        'La clave de idempotencia ya se usó con una petición distinta',
      );
    }

    if (previa.estado !== 'EN_PROCESO') {
      return {
        tipo: 'repetida',
        estado: previa.estado,
        claveAcceso: previa.clave_acceso,
        respuesta: previa.respuesta,
      };
    }

    if (previa.caducada) {
      if (previa.clave_acceso) {
        return {
          tipo: 'repetida',
          estado: 'INCIERTO',
          claveAcceso: previa.clave_acceso,
          respuesta: previa.respuesta,
        };
      }
      // Se abandonó antes de enviar nada: otro intento puede retomarla.
      const retomada = await this.db.query(
        `UPDATE idempotencia SET updated_at = now()
         WHERE tenant_id = $1 AND clave = $2 AND estado = 'EN_PROCESO'
           AND clave_acceso IS NULL
           AND updated_at < now() - make_interval(mins => $3)
         RETURNING clave`,
        [tenantId, clave, MINUTOS_ABANDONO],
      );
      if (retomada.rows.length > 0) return { tipo: 'nueva' };
    }

    throw new ConflictException(
      'Ya hay una petición en proceso con esta clave de idempotencia',
    );
  }

  /** Debe llamarse antes de enviar al SRI. Si falla, no se envía. */
  async marcarEnvio(
    tenantId: string,
    clave: string,
    claveAcceso: string,
  ): Promise<void> {
    const result = await this.db.query(
      `UPDATE idempotencia SET clave_acceso = $3, updated_at = now()
       WHERE tenant_id = $1 AND clave = $2
       RETURNING clave`,
      [tenantId, clave, claveAcceso],
    );
    if (result.rows.length === 0) {
      throw new ConflictException(
        'La reserva de idempotencia ya no existe; no se envió el comprobante',
      );
    }
  }

  /**
   * Guarda la respuesta definitiva. Con `soloSiEnProceso` no pisa un resultado
   * que un worker haya escrito antes.
   */
  async completar(
    tenantId: string,
    clave: string,
    respuesta: unknown,
    opciones: { soloSiEnProceso?: boolean } = {},
  ): Promise<void> {
    const condicion = opciones.soloSiEnProceso
      ? ` AND estado = 'EN_PROCESO'`
      : '';
    await this.db.query(
      `UPDATE idempotencia
       SET estado = 'COMPLETADO', respuesta = $3, updated_at = now()
       WHERE tenant_id = $1 AND clave = $2${condicion}`,
      [tenantId, clave, JSON.stringify(respuesta ?? null)],
    );
  }

  /** Libera la clave si nada se envió; si ya se envió la deja INCIERTO. */
  async fallar(tenantId: string, clave: string): Promise<void> {
    await this.db.query(
      `DELETE FROM idempotencia
       WHERE tenant_id = $1 AND clave = $2 AND clave_acceso IS NULL`,
      [tenantId, clave],
    );
    await this.db.query(
      `UPDATE idempotencia SET estado = 'INCIERTO', updated_at = now()
       WHERE tenant_id = $1 AND clave = $2 AND clave_acceso IS NOT NULL`,
      [tenantId, clave],
    );
  }

  /** Un documento rechazado o anulado permite volver a facturar su origen. */
  private async liberarReferenciaRechazada(
    tenantId: string,
    referencia: string,
  ): Promise<void> {
    await this.db.query(
      `UPDATE idempotencia i SET referencia = NULL, updated_at = now()
       WHERE i.tenant_id = $1 AND i.referencia = $2
         AND EXISTS (
           SELECT 1 FROM comprobantes c
           WHERE c.clave_acceso = i.clave_acceso AND c.tenant_id = i.tenant_id
             AND c.estado IN ('DEVUELTA', 'RECHAZADO', 'NO AUTORIZADO', 'ANULADO')
         )`,
      [tenantId, referencia],
    );
  }

  private async rechazarReferenciaOcupada(
    tenantId: string,
    referencia?: string,
  ): Promise<never> {
    const ocupada = referencia
      ? await this.db.queryOne<{ clave_acceso: string | null; estado: string }>(
          `SELECT clave_acceso, estado FROM idempotencia
           WHERE tenant_id = $1 AND referencia = $2`,
          [tenantId, referencia],
        )
      : null;

    if (!ocupada) {
      // La reserva desapareció entre ambas consultas: el cliente puede reintentar.
      this.logger.warn(`Reserva concurrente liberada para tenant ${tenantId}`);
      throw new ConflictException('Petición concurrente; reintente');
    }
    throw new ConflictException({
      message: 'Ya existe una emisión para esta referencia',
      claveAcceso: ocupada.clave_acceso,
      estado: ocupada.estado,
    });
  }
}
