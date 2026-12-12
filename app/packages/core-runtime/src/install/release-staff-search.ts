import { asc, eq } from 'drizzle-orm';
import { Effect, Schema } from 'effect';

import { CoreDatabase } from '../db/client.ts';
import { DatabaseIdentityEnrollmentContext } from '../db/database-identities.ts';
import { tenantModuleStates, tenants } from '../db/schema.ts';
import { installOperationalScope } from '../db/scoped-transaction.ts';
import { reconcileTenantStaffSearch } from '../modules/tenant-module-state-service.ts';
import type { TenantStaffSearchComposition } from '../modules/tenant-module-state-service.ts';
import { staffFirstBuildScope } from '../search/foundation/staff-first-build.ts';

/*
 * The release step of OntOS Search staff units (F-8). A deploy that adds or changes a module's staff search
 * registrations must provision them for every Tenant before that module's writers take traffic, or their writes are
 * refused until an operator reconciles. The migrator runs this step after every migration, against the composition of
 * the release it deploys (the module contracts derived from the same artifact the pipeline publishes): every active
 * Tenant's staff corpus is reconciled with that composition in its own transaction, under a system scope. It is
 * idempotent — an unchanged unit keeps its epochs and entries — and reports one line per Tenant; a Tenant that could
 * not be reconciled fails the step, so the deploy fails loudly instead of serving refused writes.
 */

/** The system principal the release step reconciles a Tenant as; it names no person. */
export const RELEASE_STAFF_SEARCH_PRINCIPAL = '7c000000-0000-4000-8000-00000000c0de';

/** One Tenant's staff corpus reconciled with the released composition. */
export interface ReleaseStaffSearchTenant {
  /** Why the Tenant could not be reconciled; absent when it was. */
  readonly failure?: string;
  readonly tenantId: string;
  /** Admitted units left without a serving epoch: their owners' first builds fill them. */
  readonly unbuilt: number;
}

export class ReleaseStaffSearchError extends Schema.TaggedError<ReleaseStaffSearchError>()('ReleaseStaffSearchError', {
  reason: Schema.String,
}) {}

/** Every active Tenant with a module state, in Tenant order: the Tenants whose staff corpus a release reconciles. */
const releaseTenants = Effect.fn('ReleaseStaffSearch.tenants')(function* releaseTenants() {
  const database = yield* CoreDatabase;
  const rows = yield* database.executor
    .selectDistinct({ tenantId: tenantModuleStates.tenantId })
    .from(tenantModuleStates)
    .innerJoin(tenants, eq(tenants.tenantId, tenantModuleStates.tenantId))
    .where(eq(tenants.status, 'active'))
    .orderBy(asc(tenantModuleStates.tenantId));
  return rows.map(({ tenantId }) => tenantId);
});

/** Reconciles one Tenant's staff corpus with `composition` in one transaction under the release's system scope. */
const reconcileTenant = Effect.fn('ReleaseStaffSearch.tenant')(function* reconcileTenant(
  composition: TenantStaffSearchComposition,
  tenantId: string,
) {
  const database = yield* CoreDatabase;
  const scope = yield* staffFirstBuildScope('core.release', RELEASE_STAFF_SEARCH_PRINCIPAL, tenantId);
  const enrollment = yield* DatabaseIdentityEnrollmentContext;
  const unbuilt = yield* database.executor.transaction((transaction) =>
    installOperationalScope(transaction, scope, enrollment).pipe(
      Effect.flatMap((scoped) => reconcileTenantStaffSearch(scoped, { composition, tenantId })),
    ),
  );
  const reconciled: ReleaseStaffSearchTenant = { tenantId, unbuilt: unbuilt.length };
  return reconciled;
});

const tenantsUnreadable = (cause: unknown): ReleaseStaffSearchError => {
  const error = new ReleaseStaffSearchError({ reason: 'the Tenants could not be read' });
  Object.defineProperty(error, 'cause', { enumerable: false, value: cause });
  return error;
};

/** Every active Tenant's staff corpus reconciled with the released composition, one report per Tenant. */
export const reconcileReleaseStaffSearch = Effect.fn('ReleaseStaffSearch.reconcile')(function* reconcileRelease(
  composition: TenantStaffSearchComposition,
) {
  const tenantIds = yield* releaseTenants().pipe(Effect.mapError(tenantsUnreadable));
  return yield* Effect.forEach(
    tenantIds,
    (tenantId) =>
      reconcileTenant(composition, tenantId).pipe(
        Effect.catch((error: { readonly _tag?: string }) =>
          Effect.succeed<ReleaseStaffSearchTenant>({
            failure: error._tag ?? 'the reconciliation failed',
            tenantId,
            unbuilt: 0,
          }),
        ),
      ),
    { concurrency: 1 },
  );
});

/** One line per Tenant: ids and counts only. */
export const releaseStaffSearchLines = (report: readonly ReleaseStaffSearchTenant[]): readonly string[] =>
  report.map(({ failure, tenantId, unbuilt }) =>
    failure === undefined
      ? `[release-staff-search] tenant ${tenantId}: staff search units reconciled, ${String(unbuilt)} left to their first build`
      : `[release-staff-search] tenant ${tenantId}: STAFF SEARCH RECONCILE FAILED (${failure})`,
  );

/** The Tenants the step could not reconcile; any one fails the step. */
export const releaseStaffSearchFailures = (report: readonly ReleaseStaffSearchTenant[]): readonly string[] =>
  report.flatMap(({ failure, tenantId }) => (failure === undefined ? [] : [tenantId]));
