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
 * Tenant's staff corpus is reconciled with that composition in its own transaction, under a system scope. An owner
 * with no process of its own to build its units (`ReleaseStaffFirstBuild`) has the units the reconciliation left
 * unbuilt built right after, on the owner's own database identity. It is idempotent — an unchanged unit keeps its
 * epochs and entries, a built unit is never built again — and reports one line per Tenant; a Tenant that could not be
 * reconciled or built fails the step, so the deploy fails loudly instead of serving refused writes or empty units.
 */

/** The system principal the release step reconciles a Tenant as; it names no person. */
export const RELEASE_STAFF_SEARCH_PRINCIPAL = '7c000000-0000-4000-8000-00000000c0de';

/**
 * The first build the release step runs for an owner module: it builds every unit of the module that never served in
 * one Tenant, on the owner's own database identity, which the caller has already provided.
 */
export interface ReleaseStaffFirstBuild {
  readonly build: (tenantId: string) => Effect.Effect<unknown, { readonly _tag?: string }>;
  readonly moduleKey: string;
}

/** One Tenant's staff corpus reconciled with the released composition. */
export interface ReleaseStaffSearchTenant {
  /** The modules whose unbuilt units the step built. */
  readonly built: readonly string[];
  /** Why the Tenant could not be reconciled or built; absent when it was. */
  readonly failure?: string;
  readonly tenantId: string;
  /** The module of each admitted unit still without a serving epoch: its owner's own process builds it. */
  readonly unbuilt: readonly string[];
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
  const reconciled: ReleaseStaffSearchTenant = {
    built: [],
    tenantId,
    unbuilt: unbuilt.map(({ unit }) => unit.moduleId),
  };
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
            built: [],
            failure: error._tag ?? 'the reconciliation failed',
            tenantId,
            unbuilt: [],
          }),
        ),
      ),
    { concurrency: 1 },
  );
});

/** Runs, for one reconciled Tenant, the first build of every module in `firstBuilds` it left a unit of unbuilt. */
const buildTenant = Effect.fn('ReleaseStaffSearch.build')(function* buildTenant(
  tenant: ReleaseStaffSearchTenant,
  firstBuilds: readonly ReleaseStaffFirstBuild[],
) {
  const unbuilt = new Set(tenant.unbuilt);
  const due = firstBuilds.filter(({ moduleKey }) => unbuilt.has(moduleKey));
  if (tenant.failure !== undefined || due.length === 0) {
    return tenant;
  }
  return yield* Effect.forEach(
    due,
    ({ build, moduleKey }) =>
      build(tenant.tenantId).pipe(
        Effect.as(moduleKey),
        Effect.mapError((failure) => `${moduleKey} first build: ${failure._tag ?? 'failed'}`),
      ),
    { concurrency: 1 },
  ).pipe(
    Effect.map((built): ReleaseStaffSearchTenant => {
      const builtModules = new Set(built);
      return {
        built,
        tenantId: tenant.tenantId,
        unbuilt: tenant.unbuilt.filter((moduleKey) => !builtModules.has(moduleKey)),
      };
    }),
    Effect.catch((error: string) => Effect.succeed<ReleaseStaffSearchTenant>({ ...tenant, failure: error })),
  );
});

/**
 * The first builds of the release step after every Tenant was reconciled: for each Tenant, every module in
 * `firstBuilds` whose units the reconciliation left unbuilt is built, on the identity the caller provided each build.
 */
export const buildReleaseStaffSearch = Effect.fn('ReleaseStaffSearch.firstBuilds')(function* buildRelease(
  report: readonly ReleaseStaffSearchTenant[],
  firstBuilds: readonly ReleaseStaffFirstBuild[],
) {
  return yield* Effect.forEach(report, (tenant) => buildTenant(tenant, firstBuilds), { concurrency: 1 });
});

/** One line per Tenant: ids, module keys and counts only. */
export const releaseStaffSearchLines = (report: readonly ReleaseStaffSearchTenant[]): readonly string[] =>
  report.map(({ built, failure, tenantId, unbuilt }) =>
    failure === undefined
      ? `[release-staff-search] tenant ${tenantId}: staff search units reconciled, built ${built.length === 0 ? 'none' : built.join(' ')}, ${String(unbuilt.length)} left to their owners' first builds`
      : `[release-staff-search] tenant ${tenantId}: STAFF SEARCH RELEASE FAILED (${failure})`,
  );

/** The Tenants the step could not reconcile or build; any one fails the step. */
export const releaseStaffSearchFailures = (report: readonly ReleaseStaffSearchTenant[]): readonly string[] =>
  report.flatMap(({ failure, tenantId }) => (failure === undefined ? [] : [tenantId]));
