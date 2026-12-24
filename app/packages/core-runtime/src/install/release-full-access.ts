import { and, eq } from 'drizzle-orm';
import { Clock, DateTime, Effect, Option, Result, Schema } from 'effect';

import { planReleaseRoles } from '../access/changes/release-roles.ts';
import { stableUuid } from '../access/catalog/stable-id.ts';
import { AccessChangesStore } from '../access/changes/persistence/store.ts';
import type { CatalogSnapshotId } from '../access/ids.ts';
import { AccessProjectionWriteError } from '../access/intent/projection-write-error.ts';
import { AccessProjectionWriter } from '../access/intent/projection-writer.ts';
import { TenantIntentLoader } from '../access/intent/tenant-intent-loader.ts';
import type { CatalogSnapshot } from '../access/model.ts';
import { CoreDatabase } from '../db/client.ts';
import { principals } from '../db/schema.ts';
import { installOperationalScopeFromContext } from '../db/scoped-transaction.ts';
import type { OperationalScope } from '../operations/context.ts';
import { TrustedPrincipalContextSchema } from '../actions/principal-context.ts';

/*
 * The release step of "Plný přístup" (guarantee 2 and its one exception). A capability a deploy adds reaches a role
 * only through an explicit adoption, except in a role that still is the full-access template: full access means every
 * permission, including the new ones. Only the live promotion follows the release, after publication and Novinky repair.
 *
 *   1. In every active Tenant, every role whose current revision is the full-access template unchanged (provenance
 *      `template`, template `full_access`) gets an additions-only successor revision over the newest release: the
 *      template's cells for every installed module. It stays `template`, so the next release finds it unchanged. A
 *      role a person has changed, a copy and every other role adopt nothing: they keep guarantee 2.
 *      Every role, custom ones included, that holds a capability the release retires gets a successor without those
 *      cells, pinned where it was and keeping its provenance and template: a retired capability grants nothing.
 *   2. The Tenant's SpiceDB projection is reconciled from intent, so the engine serves what intent now says; it is
 *      idempotent, so a deploy also repairs a projection an earlier one failed to write.
 *
 * Each revision is authored by the Tenant's release actor, a `system` principal derived from the Tenant whose
 * `platform_role` is `access_release_actor` (never a person, no role, no workload binding): role history names it, so
 * the revision is audited as the platform's. The database accepts it as an author for exactly that successor and
 * nothing else (`core.require_role_revision_author`, migration `access-release-actor`, the same rule as demo's). The
 * step is idempotent (a role that already holds the release's cells gets no revision), reports one line per Tenant
 * and fails the deploy on a Tenant it could not follow.
 */

/** The name role history shows for the platform's own role revisions. */
export const RELEASE_ACTOR_DISPLAY_NAME = 'OntOS · vydání oprávnění';

/** The Tenant's release actor: derived from the Tenant, so every release names the same principal. */
export const releaseActorId = (tenantId: string): string => stableUuid(`ontos.access.release-actor:${tenantId}`);

/**
 * The one job the release actor runs as, recorded as its `system_workload_key`: the database requires one on every
 * `system` principal (`core_principals_system_workload_required_ck`). No module can declare it (a module's keys start
 * with its own dotted id), so no enrollment ever adopts, binds or ends the release actor, and it holds no binding.
 */
export const RELEASE_ACTOR_WORKLOAD_KEY = 'core.access-release';

export class ReleaseFullAccessError extends Schema.TaggedError<ReleaseFullAccessError>()('ReleaseFullAccessError', {
  reason: Schema.String,
}) {}

const refusal = (reason: string): ReleaseFullAccessError => new ReleaseFullAccessError({ reason });

/** One Tenant's full-access roles followed to the newest release. */
export interface ReleaseFullAccessTenant {
  /** Why the Tenant could not be followed; absent when it was. */
  readonly failure?: string;
  /** The full-access roles that gained the release's new capabilities. */
  readonly followed: number;
  /** The other roles whose cells of retired capabilities were removed. */
  readonly retired: number;
  readonly tenantId: string;
}

/** The Tenant-wide system scope the Tenant's release actor acts in. */
const releaseActorScope = Effect.fn('ReleaseFullAccess.scope')(function* releaseActorScope(tenantId: string) {
  const principal = yield* Schema.decodeEffect(TrustedPrincipalContextSchema)({
    authContextRef: `job:${RELEASE_ACTOR_WORKLOAD_KEY}:run:${tenantId}`,
    authMethod: 'system',
    principalId: releaseActorId(tenantId),
    tenantId,
  });
  const scope: OperationalScope = { ...principal, correlationId: `${RELEASE_ACTOR_WORKLOAD_KEY}:${tenantId}` };
  return scope;
});

/**
 * The Tenant's release actor, created once as a `system` principal of the Tenant that records the release job; any
 * other row, one without that job included, is refused. The demo
 * trunk's release-time steps (module installation, internal and system workload enrollment, the access fence sweep)
 * ensure the same actor here before they resolve it as their trusted system scope.
 */
export const ensureReleaseActor = Effect.fn('ReleaseFullAccess.actor')(function* ensureReleaseActor(tenantId: string) {
  const database = yield* CoreDatabase;
  const principalId = releaseActorId(tenantId);
  const scope = yield* releaseActorScope(tenantId);
  const [actor] = yield* database.executor.transaction((transaction) =>
    installOperationalScopeFromContext(transaction, scope).pipe(
      Effect.flatMap((scoped) =>
        scoped
          .insert(principals)
          .values({
            displayName: RELEASE_ACTOR_DISPLAY_NAME,
            kind: 'system',
            platformRole: 'access_release_actor',
            principalId,
            status: 'active',
            systemWorkloadKey: RELEASE_ACTOR_WORKLOAD_KEY,
            tenantId,
          })
          // Concurrent sweepers may collide on the tenant, workload or actor index before the
          // primary key. Only the exact active actor read back in this scope can authorize a follow.
          .onConflictDoNothing()
          .pipe(
            Effect.andThen(
              scoped
                .select({
                  kind: principals.kind,
                  platformRole: principals.platformRole,
                  status: principals.status,
                  workload: principals.systemWorkloadKey,
                })
                .from(principals)
                .where(and(eq(principals.tenantId, tenantId), eq(principals.principalId, principalId))),
            ),
          ),
      ),
    ),
  );
  if (
    actor?.kind !== 'system' ||
    actor.platformRole !== 'access_release_actor' ||
    actor.status !== 'active' ||
    actor.workload !== RELEASE_ACTOR_WORKLOAD_KEY
  ) {
    return yield* refusal(`principal ${principalId} is not the Tenant's active release actor`);
  }
  return scope;
});

/**
 * Follows one Tenant's full-access roles to `release` as its release actor, then reconciles the Tenant's projection.
 * Answers how many roles gained capabilities.
 */
const followTenant = Effect.fn('ReleaseFullAccess.tenant')(function* followTenant(
  release: CatalogSnapshot,
  tenantId: string,
) {
  const store = yield* AccessChangesStore;
  const loader = yield* TenantIntentLoader;
  const projection = yield* AccessProjectionWriter;
  const scope = yield* ensureReleaseActor(tenantId);
  const [changes, intent] = yield* Effect.all([store.loadTenantChanges(scope), loader.loadProjection(scope)], {
    concurrency: 1,
  });
  const plan = planReleaseRoles(release, changes.roles, intent);
  if (Result.isFailure(plan)) {
    return yield* refusal(plan.failure);
  }
  const decidedAt = DateTime.toDateUtc(DateTime.makeUnsafe(yield* Clock.currentTimeMillis));
  const { follows, retirements } = plan.success;
  yield* Effect.forEach(
    follows,
    ({ catalogSnapshotId, edit }) =>
      store.recordRoleRevision({ catalogSnapshotId, decidedAt, edit, followsTemplate: true, scope }),
    { concurrency: 1, discard: true },
  );
  yield* Effect.forEach(
    retirements,
    ({ catalogSnapshotId, edit }) =>
      store.recordRoleRevision({
        catalogSnapshotId,
        decidedAt,
        edit,
        expectedCurrentId: release.id,
        retiresCapabilities: true,
        scope,
      }),
    { concurrency: 1, discard: true },
  );
  yield* projection.reconcileTenant({ scope });
  return { followed: follows.length, retired: retirements.length };
});

/** Expose the failed phase and RPC status, never transport messages, tuple contents or credentials. */
const failureOf = (error: { readonly _tag: string }): string => {
  if (Schema.is(ReleaseFullAccessError)(error)) {
    return `${error._tag}: ${error.reason}`;
  }
  if (!Schema.is(AccessProjectionWriteError)(error)) {
    return error._tag;
  }
  return `${error._tag}: ${[error.code, error.projectionDiagnostic].filter(Boolean).join(' ')}`;
};

/** Every active Tenant's full-access roles followed to `release`, one report per Tenant. */
export const followReleaseFullAccess = Effect.fn('ReleaseFullAccess.follow')(function* followReleaseFullAccess(
  expectedId: CatalogSnapshotId,
  tenantIds: readonly string[],
) {
  const store = yield* AccessChangesStore;
  const current = yield* store.loadPublishedCatalog();
  if (Option.isNone(current) || current.value.id !== expectedId) {
    return yield* refusal(`release ${expectedId} is no longer current; retry publication`);
  }
  const release = current.value;
  // The operator pool has two connections. Each tenant has its own actor, transaction scope and
  // projection fence; never run two follows of the same tenant or overlap revisions inside one.
  const report = yield* Effect.forEach(
    new Set(tenantIds),
    (tenantId) =>
      followTenant(release, tenantId).pipe(
        Effect.map(({ followed, retired }): ReleaseFullAccessTenant => ({ followed, retired, tenantId })),
        Effect.catch((error: { readonly _tag: string }) =>
          Effect.succeed<ReleaseFullAccessTenant>({ failure: failureOf(error), followed: 0, retired: 0, tenantId }),
        ),
      ),
    { concurrency: 2 },
  );
  return { release, report };
});

/** One line per Tenant: ids and counts only. */
export const releaseFullAccessLines = (
  release: CatalogSnapshot,
  report: readonly ReleaseFullAccessTenant[],
): readonly string[] =>
  report.map(({ failure, followed, retired, tenantId }) =>
    failure === undefined
      ? `[release-full-access] tenant ${tenantId}: release ${release.id}, ${String(followed)} full-access role(s) gained capabilities, ${String(retired)} other role(s) lost retired capabilities, access projection reconciled`
      : `[release-full-access] tenant ${tenantId}: FULL ACCESS FOLLOW FAILED (${failure})`,
  );
