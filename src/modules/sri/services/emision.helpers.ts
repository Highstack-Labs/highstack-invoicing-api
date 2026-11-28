import { ConflictException } from '@nestjs/common';
import type { SriRepositoryService } from './sri-repository.service';
import type { SriOperationResult } from '../interfaces';

/** Origen del comprobante en el sistema externo (p. ej. un pago de la clínica). */
export interface ReferenciaExterna {
  tipo: string;
  id: string;
}

export interface EmisionOpciones {
  referencia?: ReferenciaExterna;
  /** Se invoca justo antes de enviar al SRI. Si falla, no se envía. */
  antesDeEnviar?: (claveAcceso: string) => Promise<void>;
}

/**
 * Datos de propiedad que acompañan a todo evento. Quien entrega eventos
 * (webhooks, tiempo real) solo lo hace al tenant indicado aquí.
 */
export function contextoEvento(
  emisor: { id: string; tenant_id: string },
  referencia?: ReferenciaExterna,
): { tenantId: string; emisorId: string; referencia?: ReferenciaExterna } {
  return {
    tenantId: emisor.tenant_id,
    emisorId: emisor.id,
    ...(referencia ? { referencia } : {}),
  };
}

/** Columnas de `comprobantes` para la referencia externa. */
export function camposReferencia(referencia?: ReferenciaExterna): {
  tipo_sistema_externo?: string;
  id_referencia_externa?: string;
} {
  return {
    tipo_sistema_externo: referencia?.tipo,
    id_referencia_externa: referencia?.id,
  };
}

/** Valida un secuencial indicado por el cliente y adelanta el contador. */
export async function usarSecuencialManual(
  repository: SriRepositoryService,
  datos: {
    puntoEmisionId: string;
    tipoComprobante: string;
    ambiente: string;
    secuencial: string;
  },
): Promise<string> {
  const secuencial = datos.secuencial.padStart(9, '0');
  const ocupado = await repository.existeSecuencialVigente({
    ...datos,
    secuencial,
  });
  if (ocupado) {
    throw new ConflictException(
      `Ya existe un comprobante vigente con el secuencial ${secuencial} en este punto de emisión`,
    );
  }
  await repository.registrarSecuencialManual(
    datos.puntoEmisionId,
    datos.tipoComprobante,
    secuencial,
  );
  return secuencial;
}

/** Resultado que se registra cuando el SRI no respondió: queda PENDIENTE. */
export function resultadoSinRespuesta(
  claveAcceso: string,
  error: unknown,
): SriOperationResult {
  return {
    success: false,
    claveAcceso,
    estado: 'PENDIENTE',
    mensajes: [
      {
        identificador: 'SRI_TIMEOUT',
        mensaje: (error as Error).message,
        tipo: 'ERROR',
      },
    ],
  };
}

export const ESTADOS_RECHAZO = ['RECHAZADO', 'DEVUELTA', 'NO AUTORIZADO'];
