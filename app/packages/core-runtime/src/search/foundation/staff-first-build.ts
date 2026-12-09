import { eq } from 'drizzle-orm';
import { Duration, Effect, Layer, Schedule, Schema } from 'effect';
import type { SqlError } from 'effect/sql/SqlError';

import { TrustedPrincipalContextSchema } from '../../actions/principal-context.ts';
import { CoreDatabase } from '../../db/client.ts';
import { tenantModuleStates } from '../../db/schema.ts';
import { installOperationalScope } from '../../db/scoped-transaction.ts';
import type { ScopedTransactionExecutor } from '../../db/scoped-transaction.ts';
import { moduleStateAllowsAccess } from '../../modules/module-state-access.ts';
import { TenantModuleStateSchema } from '../../modules/tenant-module-state-service.ts';
import type { OperationalScope } from '../../operations/context.ts';
import type { OperationContextUnavailable } from '../../operations/operation-context-unavailable.ts';

/*
 * The first build of an owner's OntOS Search staff units (F-8). Core provisions a contributing
 * module's units when the module is activated, installed or its registration changes; a provisioned
 * unit serves nothing until its owner builds it. Each indexed owner runs this sweep in a process that
 * holds its own database identity: on every pass it reads, without a tenant scope, the tenants whose
 * module state admits reads, and asks its own first build for each. The build opens a building epoch
 * only for a unit that never served and builds nothing (`begin-first`), so a pass over built units
 * changes nothing and a unit provisioned later is built on the next pass. A failed build is logged and
 * retried on the next pass; it never stops the sweep.
 */

/** How long a sweep waits after a pass before it reads the tenants again. */
export const CORE_SEARCH_STAFF_FIRST_BUILD_INTERVAL = Duration.seconds(30);

/** The tenant-wide system scope an owner's first build of one tenant runs under. */
export const staffFirstBuildScope = Effect.fn('CoreSearchStaffFirstBuild.scope')(function* firstBuildScope(
  moduleKey: string,
  principalId: string,
  tenantId: string,
) {
  const principal = yield* Schema.decodeEffect(TrustedPrincipalContextSchema)({
    authContextRef: `job:${moduleKey}.staff-search-first-build:run:${tenantId}`,
    authMethod: 'system',
    principalId,
    tenantId,
  });
  const scope: OperationalScope = { ...principal, correlationId: `${moduleKey}:staff-search-first-build:${tenantId}` };
  return scope;
});

/** What a first-build transaction itself fails with: the database, or the scope it could not install. */
export type StaffFirstBuildTransactionError = SqlError | OperationContextUnavailable;

/** One short owner transaction of a first build in `scope`, on the process's own Core database identity. */
export const staffFirstBuildTransaction = Effect.fn('CoreSearchStaffFirstBuild.transaction')(
  function* firstBuildTransaction<Value, Failure, Requirements>(
    scope: OperationalScope,
    body: (transaction: ScopedTransactionExecutor) => Effect.Effect<Value, Failure, Requirements>,
  ): Effect.fn.Return<Value, Failure | StaffFirstBuildTransactionError, Requirements | CoreDatabase> {
    const database = yield* CoreDatabase;
    return yield* database.executor.transaction((transaction) =>
      installOperationalScope(transaction, scope).pipe(Effect.flatMap(body)),
    );
  },
);

/** The tenants whose `moduleKey` state admits reads, read without a tenant scope. */
export const staffFirstBuildTenants = Effect.fn('CoreSearchStaffFirstBuild.tenants')(function* tenants(
  moduleKey: string,
) {
  const database = yield* CoreDatabase;
  const rows = yield* database.executor
    .select({ state: tenantModuleStates.state, tenantId: tenantModuleStates.tenantId })
    .from(tenantModuleStates)
    .where(eq(tenantModuleStates.moduleKey, moduleKey));
  return rows.flatMap(({ state, tenantId }) =>
    Schema.is(TenantModuleStateSchema)(state) && moduleStateAllowsAccess(state, 'read') ? [tenantId] : [],
  );
});

/** A failed first build is logged and left to the next pass. */
const logFailure =
  (message: string) =>
  <Failure>(failure: Failure) =>
    Effect.logWarning(message, failure);

/**
 * The sweep of one owner for the lifetime of the layer's scope: `build` runs once per tenant per pass,
 * one tenant at a time, and its failure is logged and left to the next pass.
 */
export const staffFirstBuildSweep = <Failure, Requirements>(
  moduleKey: string,
  build: (tenantId: string) => Effect.Effect<unknown, Failure, Requirements>,
) =>
  Layer.effectDiscard(
    staffFirstBuildTenants(moduleKey).pipe(
      Effect.flatMap((tenants) =>
        Effect.forEach(
          tenants,
          (tenantId) =>
            build(tenantId).pipe(
              Effect.matchEffect({
                onFailure: logFailure('OntOS Search staff first build failed'),
                onSuccess: () => Effect.void,
              }),
            ),
          { concurrency: 1, discard: true },
        ),
      ),
      Effect.matchEffect({
        onFailure: logFailure('OntOS Search staff first build pass failed'),
        onSuccess: () => Effect.void,
      }),
      Effect.repeat(Schedule.spaced(CORE_SEARCH_STAFF_FIRST_BUILD_INTERVAL)),
      Effect.forkScoped,
    ),
  );
