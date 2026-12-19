import { eq } from 'drizzle-orm';
import { Context, Effect, Layer } from 'effect';

import { CoreDatabase } from '../db/client.ts';
import { tenants } from '../db/schema.ts';
import type { CoreDatabaseExecutor } from '../db/types.ts';
import { TenantModuleStateReadUnavailableError } from './tenant-module-state-errors.ts';

/*
 * Whether a Tenant may be served at all, for a surface that admits no principal and so passes no credential check that
 * would ask it: an anonymous public document. A suspended or archived Tenant, and one Core does not know, is not
 * served, whatever its module states still say.
 */

export interface TenantServingStatusContract {
  readonly isServed: (tenantId: string) => Effect.Effect<boolean, TenantModuleStateReadUnavailableError>;
}

export class TenantServingStatus extends Context.Service<TenantServingStatus, TenantServingStatusContract>()(
  '@app/core-runtime/modules/tenant-serving-status/TenantServingStatus',
) {}

export const makeTenantServingStatus = (database: {
  readonly executor: Pick<CoreDatabaseExecutor, 'select'>;
}): TenantServingStatusContract => ({
  isServed: (tenantId) =>
    database.executor
      .select({ status: tenants.status })
      .from(tenants)
      .where(eq(tenants.tenantId, tenantId))
      .limit(1)
      .pipe(
        Effect.map(([tenant]) => tenant?.status === 'active'),
        Effect.mapError(
          (cause) =>
            new TenantModuleStateReadUnavailableError({
              cause,
              code: 'tenant_module_state_read_unavailable',
              reason: 'Tenant status is temporarily unavailable',
            }),
        ),
      ),
});

export const TenantServingStatusLive = Layer.effect(
  TenantServingStatus,
  CoreDatabase.pipe(Effect.map(makeTenantServingStatus)),
);
