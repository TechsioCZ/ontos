import { Effect, Redacted } from 'effect';
import { sql } from 'drizzle-orm';
import { SHARED_RUNTIME_IDENTITY } from '../db/database-identity-manifest.ts';

import { DATABASE_POOLS, makeCoreDatabase } from '../db/client.ts';
import type { CoreDatabaseExecutor } from '../db/types.ts';
import { parseDatabaseConfig } from '../db/config.ts';
import { defineDatabaseIdentityEnrollment } from '../db/database-identities.ts';
import type { DatabaseIdentityEnrollment } from '../db/database-identities.ts';
import { installOperationalScope } from '../db/scoped-transaction.ts';
import type { ActiveApplicationCompositionSnapshot } from '../modules/active-application-composition.ts';
import { buildApplicationCompositionCatalog } from '../modules/application-composition-catalog.ts';
import { reconcileTenantStaffSearch } from '../modules/tenant-module-state-service.ts';
import type { TenantStaffSearchComposition } from '../modules/tenant-module-state-service.ts';
import { staffFirstBuildScope } from '../search/foundation/staff-first-build.ts';

/**
 * Leaves the tenant's OntOS Search staff corpus as an activation leaves it: exactly the admitted
 * staff units of `composition` for the modules whose state admits reads. A fixture that activates
 * its modules with its own SQL calls this afterwards, because owner writers refuse a staff write
 * for a unit Core has not provisioned. `principalId` is the tenant principal the system scope names;
 * `enrollment` is the database identities its scoped writes are verified against.
 */
export const reconcileFixtureStaffSearch = Effect.fn('FixtureStaffSearch.reconcile')(function* reconcile(
  executor: CoreDatabaseExecutor,
  input: {
    readonly composition: TenantStaffSearchComposition;
    readonly enrollment: DatabaseIdentityEnrollment;
    readonly principalId: string;
    readonly tenantId: string;
  },
) {
  const scope = yield* staffFirstBuildScope('core', input.principalId, input.tenantId);
  return yield* executor.transaction(
    Effect.fn('FixtureStaffSearch.provisionScopedCorpus')(function* provisionScopedFixtureCorpus(transaction) {
      // The fixture administrator owns the clone but has no operational scope authority. Provision as the Core
      // runtime identity so its real grants, tenant scope and staff routines apply to every statement below.
      yield* transaction.execute(sql`set local role ${sql.identifier(SHARED_RUNTIME_IDENTITY.role)}`);
      const scoped = yield* installOperationalScope(transaction, scope, input.enrollment);
      return yield* reconcileTenantStaffSearch(scoped, { composition: input.composition, tenantId: input.tenantId });
    }),
  );
});

/** `reconcileFixtureStaffSearch` over the fixture's admin connection, for the published `snapshot`. */
export const provisionFixtureStaffSearch = Effect.fn('FixtureStaffSearch.provision')(function* provision(input: {
  readonly adminConnectionString: Redacted.Redacted;
  /** The identities the admin connection's scoped writes are verified against; by default none beyond Core's own. */
  readonly enrollment?: DatabaseIdentityEnrollment;
  readonly principalId: string;
  readonly snapshot: ActiveApplicationCompositionSnapshot;
  readonly tenantId: string;
}) {
  const enrollment = input.enrollment ?? defineDatabaseIdentityEnrollment([]);
  const { composition, configuration } = yield* Effect.all(
    {
      composition: buildApplicationCompositionCatalog(input.snapshot.composition),
      configuration: parseDatabaseConfig({ DATABASE_URL: Redacted.value(input.adminConnectionString) }),
    },
    { concurrency: 1 },
  );
  return yield* Effect.scoped(
    makeCoreDatabase(configuration, DATABASE_POOLS.operator).pipe(
      Effect.flatMap(({ executor }) =>
        reconcileFixtureStaffSearch(executor, {
          composition,
          enrollment,
          principalId: input.principalId,
          tenantId: input.tenantId,
        }),
      ),
    ),
  );
});
