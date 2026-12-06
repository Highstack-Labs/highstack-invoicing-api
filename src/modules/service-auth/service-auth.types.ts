/** Permisos que el sistema clínico puede solicitar en su token de servicio. */
export const SERVICE_SCOPES = [
  'billing:read',
  'billing:emit',
  'billing:void',
  'billing:admin',
] as const;

export type ServiceScope = (typeof SERVICE_SCOPES)[number];

/** Identidad verificada de una llamada servidor-a-servidor. */
export interface ServiceAuthContext {
  /** Claim `tid`: id de la clínica = id del tenant. */
  tenantId: string;
  /** Claim `sub`: usuario del sistema clínico que originó la acción. */
  actorId: string;
  /** Claim `crole`: rol del usuario dentro de la clínica (informativo). */
  clinicRole?: string;
  scopes: string[];
  /** Claim `jti`. */
  tokenId?: string;
}
