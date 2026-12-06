export interface CorsSettings {
  allowedOrigins: string[];
  nodeEnv: string;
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
 * - API interna (`/internal/`): solo servidor-a-servidor, es decir SIN cabecera
 *   Origin. Una petición de navegador se rechaza.
 * - Resto: orígenes permitidos; en producción se exige Origin.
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
          new Error('CORS: la API interna no admite llamadas desde navegador'),
        );
      }
      return callback(null, { ...base, origin: false });
    }

    if (!origin) {
      if (settings.nodeEnv === 'production') {
        return callback(new Error('CORS: Origin requerido en producción'));
      }
      return callback(null, { ...base, origin: false });
    }

    if (settings.allowedOrigins.includes(origin)) {
      return callback(null, { ...base, origin: true });
    }
    return callback(new Error('CORS: Origen no permitido'));
  };
}
