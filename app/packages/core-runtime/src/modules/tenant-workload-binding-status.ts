import { and, eq, inArray, ne, or, sql } from 'drizzle-orm';
import { Context, Effect, Layer } from 'effect';

import { CoreDatabase } from '../db/client.ts';
import { accessWorkloadBindings, principals } from '../db/schema.ts';
import type { CoreDatabaseExecutor, CoreTransaction } from '../db/types.ts';
import { TenantModuleStateReadUnavailableError } from './tenant-module-state-errors.ts';

/*
 * Whether a Tenant's machine identities still hold their workload bindings, for a surface that admits no principal and
 * so passes no workload check that would ask it: an anonymous public document built by those identities. A revoked
 * binding, or a bound Principal that is not active, is not held. Who revoked a binding is in Core's own audit record of
 * the revocation; nothing is recorded here.
 */

/** One workload and the kind of Principal that has to hold it: one key may be held by identities of several kinds. */
interface RequiredWorkloadBinding {
  readonly principalKind: 'integration' | 'system';
  readonly workloadKey: string;
}

export interface TenantWorkloadBindingStatusContract {
  /** True only when every named workload has an active binding to an active Principal of that kind in the Tenant. */
  readonly allBound: (
    tenantId: string,
    required: readonly RequiredWorkloadBinding[],
  ) => Effect.Effect<boolean, TenantModuleStateReadUnavailableError>;
}

export class TenantWorkloadBindingStatus extends Context.Service<
  TenantWorkloadBindingStatus,
  TenantWorkloadBindingStatusContract
>()('@app/core-runtime/modules/tenant-workload-binding-status/TenantWorkloadBindingStatus') {}

const identityOf = (binding: { readonly principalKind: string; readonly workloadKey: string }): string =>
  `${binding.principalKind}:${binding.workloadKey}`;

/** The kind and key of each of these workloads that an active Principal of the Tenant is bound to. */
const readHeldBindings = Effect.fnUntraced(function* readHeldBindings(
  transaction: CoreTransaction,
  tenantId: string,
  workloadKeys: readonly string[],
) {
  // Row security of the bindings and Principals reads the Tenant of the transaction.
  yield* transaction.execute(sql`select set_config('ontos.tenant_id', ${tenantId}, true)`);
  const samePrincipal = and(
    eq(principals.tenantId, accessWorkloadBindings.tenantId),
    eq(principals.principalId, accessWorkloadBindings.principalId),
  );
  return yield* transaction
    .selectDistinct({ principalKind: principals.kind, workloadKey: accessWorkloadBindings.workloadKey })
    .from(accessWorkloadBindings)
    .innerJoin(principals, samePrincipal)
    .where(
      and(
        eq(accessWorkloadBindings.tenantId, tenantId),
        eq(accessWorkloadBindings.status, 'active'),
        inArray(accessWorkloadBindings.workloadKey, workloadKeys),
        eq(principals.status, 'active'),
        // A system Principal counts only for the workload it records, so what is asked of one is its job's own key.
        or(ne(principals.kind, 'system'), eq(principals.systemWorkloadKey, accessWorkloadBindings.workloadKey)),
      ),
    );
});

export const makeTenantWorkloadBindingStatus = (database: {
  readonly executor: Pick<CoreDatabaseExecutor, 'transaction'>;
}): TenantWorkloadBindingStatusContract => ({
  allBound: (tenantId, required) =>
    database.executor
      .transaction((transaction) =>
        readHeldBindings(
          transaction,
          tenantId,
          required.map(({ workloadKey }) => workloadKey),
        ),
      )
      .pipe(
        Effect.map((held) => {
          const identities = new Set(held.map(identityOf));
          return required.every((binding) => identities.has(identityOf(binding)));
        }),
        Effect.mapError(
          (cause) =>
            new TenantModuleStateReadUnavailableError({
              cause,
              code: 'tenant_module_state_read_unavailable',
              reason: 'Tenant workload bindings are temporarily unavailable',
            }),
        ),
      ),
});

export const TenantWorkloadBindingStatusLive = Layer.effect(
  TenantWorkloadBindingStatus,
  CoreDatabase.pipe(Effect.map(makeTenantWorkloadBindingStatus)),
);
