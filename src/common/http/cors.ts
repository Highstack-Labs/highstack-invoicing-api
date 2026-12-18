import { ForbiddenException } from '@nestjs/common';

export interface CorsSettings {
  allowedOrigins: string[];
}

export interface CorsRequest {
  headers: Record<string, string | string[] | undefined>;
  url?: string;
}

export interface CorsResult {
  origin: boolean;
  methods: string[];
  allowedHeaders: string[];
  credentials: boolean;
}

export const INTERNAL_API_PREFIX = '/internal/';

const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'];
const HEADERS = [
  'Content-Type',
  'Authorization',
  'X-Tenant-ID',
  'X-Output-Format',
  'Idempotency-Key',
];

/**
 * Política CORS por petición.
 *
 * CORS no autentica: solo indica al navegador si puede leer la respuesta.
 * El control de acceso real lo hacen el JWT y los tokens de servicio.
 *
 * - API interna (`/internal/`): solo servidor-a-servidor, es decir SIN cabecera
 *   Origin. Una petición de navegador se rechaza con 403.
 * - Resto:
 *   - Sin Origin (curl, healthchecks, integraciones servidor-a-servidor): se
 *     atiende sin cabeceras CORS, en cualquier entorno.
 *   - Origen permitido: se atiende con cabeceras CORS.
 *   - Origen no permitido: se atiende sin cabeceras CORS; el navegador bloquea
 *     la respuesta (y la petición, si requiere preflight).
 */
export function corsOptionsDelegate(settings: CorsSettings) {
  return (
    req: CorsRequest,
    callback: (error: Error | null, options?: CorsResult) => void,
  ): void => {
    const origin = req.headers.origin as string | undefined;
    const internal = (req.url ?? '').startsWith(INTERNAL_API_PREFIX);
    const base = {
      methods: METHODS,
      allowedHeaders: HEADERS,
      credentials: true,
    };

    if (internal) {
      if (origin) {
        return callback(
          new ForbiddenException(
            'CORS: la API interna no admite llamadas desde navegador',
          ),
        );
      }
      return callback(null, { ...base, origin: false });
    }

    const allowed = !!origin && settings.allowedOrigins.includes(origin);
    return callback(null, { ...base, origin: allowed });
  };
}
