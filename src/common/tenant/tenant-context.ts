import { AsyncLocalStorage } from 'node:async_hooks';
import { ForbiddenException } from '@nestjs/common';

/**
 * Alcance de datos de la operación en curso.
 *
 * - `tenant`: solo se ven y modifican datos de ese tenant (una clínica).
 * - `system`: sin filtro. Reservado a SUPERADMIN y a procesos internos de la
 *   plataforma (despacho de webhooks, verificaciones globales de unicidad).
 */
export type TenantScope =
  | { kind: 'tenant'; tenantId: string; actorId?: string }
  | { kind: 'system'; actorId?: string };

export const TENANT_CONTEXT_MISSING =
  'Operación rechazada: no hay un tenant asociado a esta petición';

const storage = new AsyncLocalStorage<TenantScope>();

function assertValid(scope: TenantScope): void {
  if (scope?.kind === 'system') return;
  if (scope?.kind === 'tenant' && scope.tenantId) return;
  throw new ForbiddenException(TENANT_CONTEXT_MISSING);
}

export const TenantContext = {
  /** Ejecuta `fn` (y todo lo asíncrono que dispare) dentro del alcance dado. */
  run<T>(scope: TenantScope, fn: () => T): T {
    assertValid(scope);
    return storage.run(scope, fn);
  },

  /** Ejecuta `fn` sin filtro de tenant. Usar solo para tareas de plataforma. */
  runAsSystem<T>(fn: () => T): T {
    return storage.run({ kind: 'system' }, fn);
  },

  get(): TenantScope | undefined {
    return storage.getStore();
  },

  /** Alcance actual. Falla cerrado: sin contexto no se accede a datos. */
  require(): TenantScope {
    const scope = storage.getStore();
    if (!scope) throw new ForbiddenException(TENANT_CONTEXT_MISSING);
    return scope;
  },

  /**
   * Valor para las condiciones `($n::uuid IS NULL OR tenant_id = $n)`:
   * el tenant actual, o `null` en alcance de sistema.
   */
  tenantFilter(): string | null {
    const scope = TenantContext.require();
    return scope.kind === 'tenant' ? scope.tenantId : null;
  },
};
