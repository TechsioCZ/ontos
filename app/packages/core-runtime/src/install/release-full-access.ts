import { and, eq } from 'drizzle-orm';
import { Clock, DateTime, Effect, Option, Result, Schema } from 'effect';

import { FULL_ACCESS_ROLE_TEMPLATE_KEY, compileFullAccessRole } from '../access/bootstrap/full-access-role.ts';
import { buildAccessCatalogRelease } from '../access/catalog/release.ts';
import { stableUuid } from '../access/catalog/stable-id.ts';
import { lineageParents } from '../access/changes/catalog-diff.ts';
import { AccessChangesStore } from '../access/changes/persistence/store.ts';
import { RoleCellEditSchema, planRoleCellEdit } from '../access/changes/role-edits.ts';
import type { RoleWithRevision } from '../access/changes/role-edits.ts';
import { ModuleKeySchema } from '../access/ids.ts';
import { AccessProjectionWriter } from '../access/intent/projection-writer.ts';
import { TenantIntentLoader } from '../access/intent/tenant-intent-loader.ts';
import { retiredKeysOf } from '../access/model.ts';
import type { CatalogRetirement, CatalogSnapshot } from '../access/model.ts';
import type { AccessCatalogModule } from '../authorization/access-declaration.ts';
import { CoreDatabase } from '../db/client.ts';
import { accessCatalogSnapshots, principals } from '../db/schema.ts';
import { installOperationalScope } from '../db/scoped-transaction.ts';
import type { OperationalScope } from '../operations/context.ts';
import { TrustedPrincipalContextSchema } from '../actions/principal-context.ts';

/*
 * The release step of "Plný přístup" (guarantee 2 and its one exception). A capability a deploy adds reaches a role
 * only through an explicit adoption, except in a role that still is the full-access template: full access means every
 * permission, including the new ones. The migrator runs this step after every migration, against the access catalog
 * the deployed artifact ships (`topology/authorization-catalog.json`):
 *
 *   1. The catalog of the deployed modules becomes the newest published release when it is new. A catalog that is
 *      already a published release (a rollback) publishes nothing: the newest release stays. A new catalog that drops
 *      a capability of the newest release without declaring its lineage or its retirement
 *      (`topology/access-catalog-retirements.json`, stored with the release) is refused and publishes nothing, so no
 *      role is ever pinned to a release that cannot express what it holds.
 *   2. In every active Tenant, every role whose current revision is the full-access template unchanged (provenance
 *      `template`, template `full_access`) gets an additions-only successor revision over the newest release: the
 *      template's cells for every installed module. It stays `template`, so the next release finds it unchanged. A
 *      role a person has changed, a copy and every other role adopt nothing: they keep guarantee 2.
 *      Every role, custom ones included, that holds a capability the release retires gets a successor without those
 *      cells, pinned where it was and keeping its provenance and template: a retired capability grants nothing.
 *   3. The Tenant's SpiceDB projection is reconciled from intent, so the engine serves what intent now says; it is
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

export class ReleaseFullAccessError extends Schema.TaggedError<ReleaseFullAccessError>()('ReleaseFullAccessError', {
  reason: Schema.String,
}) {}

const refusal = (reason: string, cause?: unknown): ReleaseFullAccessError => {
  const error = new ReleaseFullAccessError({ reason });
  if (cause !== undefined) {
    Object.defineProperty(error, 'cause', { enumerable: false, value: cause });
  }
  return error;
};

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

/**
 * The capabilities of `newest` that `candidate` neither declares, names as its lineage nor declares retired: a
 * candidate that drops one is not a successor of the newest release.
 */
export const droppedCapabilities = (newest: CatalogSnapshot, candidate: CatalogSnapshot): readonly string[] => {
  const kept = new Set([
    ...candidate.entries.flatMap((entry) => [entry.key, ...lineageParents(entry)]),
    ...retiredKeysOf(candidate),
  ]);
  return newest.entries.flatMap(({ key }) => (kept.has(key) ? [] : [key]));
};

/** Whether release `id` was ever published; a release's id derives from its entries. */
const releasePublished = Effect.fn('ReleaseFullAccess.published')(function* releasePublished(id: string) {
  const database = yield* CoreDatabase;
  const rows = yield* database.executor
    .select({ id: accessCatalogSnapshots.catalogSnapshotId })
    .from(accessCatalogSnapshots)
    .where(eq(accessCatalogSnapshots.catalogSnapshotId, id))
    .limit(1);
  return rows.length > 0;
});

/**
 * Publishes the deployed catalog as the newest release unless it already is or was published before (a rollback keeps
 * the newest release); refuses a new catalog that drops a capability of the newest release. Answers the newest
 * release.
 */
export const publishDeployedRelease = Effect.fn('ReleaseFullAccess.publish')(function* publishDeployedRelease(
  modules: readonly AccessCatalogModule[],
  retired: readonly CatalogRetirement[],
) {
  const store = yield* AccessChangesStore;
  const publishedAt = DateTime.toDateUtc(DateTime.makeUnsafe(yield* Clock.currentTimeMillis));
  const built = buildAccessCatalogRelease({
    installedModuleKeys: modules.map(({ moduleId }) => ModuleKeySchema.make(moduleId)),
    modules,
    publishedAt,
    retired,
  });
  if (Result.isFailure(built)) {
    return yield* refusal(`the deployed access catalog is refused: ${built.failure.reason}`, built.failure);
  }
  const candidate = built.success;
  const newest = yield* store
    .loadPublishedCatalog()
    .pipe(Effect.mapError((cause) => refusal('the newest release could not be read', cause)));
  if (Option.isSome(newest)) {
    const known = yield* releasePublished(candidate.id).pipe(
      Effect.mapError((cause) => refusal('the published releases could not be read', cause)),
    );
    if (known) {
      return newest.value;
    }
    const dropped = droppedCapabilities(newest.value, candidate);
    if (dropped.length > 0) {
      return yield* refusal(
        `the deployed access catalog drops ${dropped.join(', ')} without declaring lineage or retirement`,
      );
    }
  }
  yield* store
    .publishCatalog(
      Option.isSome(newest) ? { expectedCurrentId: newest.value.id, snapshot: candidate } : { snapshot: candidate },
    )
    .pipe(Effect.mapError((cause) => refusal('the deployed access catalog could not be published', cause)));
  return candidate;
});

/**
 * Whether a role still is the Tenant-wide full-access template, unchanged by any person. The database holds the release
 * actor to the same rule (`core.require_role_revision_author`).
 */
export const followsFullAccess = (role: RoleWithRevision): boolean =>
  role.role.legalEntityId === undefined &&
  role.revision.provenance === 'template' &&
  role.revision.templateKey === FULL_ACCESS_ROLE_TEMPLATE_KEY;

/** The release restricted to the modules a Tenant has installed: what its full access covers. */
const installedRelease = (release: CatalogSnapshot, installed: ReadonlySet<string>): CatalogSnapshot => ({
  ...release,
  entries: release.entries.filter(({ moduleKey }) => installed.has(moduleKey)),
});

/** The Tenant-wide system scope the Tenant's release actor acts in. */
const releaseActorScope = Effect.fn('ReleaseFullAccess.scope')(function* releaseActorScope(tenantId: string) {
  const principal = yield* Schema.decodeEffect(TrustedPrincipalContextSchema)({
    authContextRef: `job:core.access-release:run:${tenantId}`,
    authMethod: 'system',
    principalId: releaseActorId(tenantId),
    tenantId,
  });
  const scope: OperationalScope = { ...principal, correlationId: `core.access-release:${tenantId}` };
  return scope;
});

/** The Tenant's release actor, created once as a `system` principal of the Tenant; any other row is refused. */
const ensureReleaseActor = Effect.fn('ReleaseFullAccess.actor')(function* ensureReleaseActor(tenantId: string) {
  const database = yield* CoreDatabase;
  const principalId = releaseActorId(tenantId);
  const scope = yield* releaseActorScope(tenantId);
  const [actor] = yield* database.executor.transaction((transaction) =>
    installOperationalScope(transaction, scope).pipe(
      Effect.flatMap((scoped) =>
        scoped
          .insert(principals)
          .values({
            displayName: RELEASE_ACTOR_DISPLAY_NAME,
            kind: 'system',
            platformRole: 'access_release_actor',
            principalId,
            status: 'active',
            tenantId,
          })
          .onConflictDoNothing({ target: principals.principalId })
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
    actor.workload !== null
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
  const installed = new Set(
    intent.scopes.flatMap(({ installations }) => installations.map(({ moduleKey }) => moduleKey)),
  );
  const compiled = compileFullAccessRole(installedRelease(release, installed));
  if (Result.isFailure(compiled)) {
    return yield* refusal(compiled.failure.map(({ reason }) => reason).join('; '));
  }
  const decidedAt = DateTime.toDateUtc(DateTime.makeUnsafe(yield* Clock.currentTimeMillis));
  const retiredKeys = retiredKeysOf(release);
  const retiredCells = (role: RoleWithRevision) =>
    role.revision.cells.filter(({ capabilityKey }) => retiredKeys.has(capabilityKey));
  // A full-access role follows the release: its new cells, without the cells of capabilities the release retires.
  const follows = changes.roles.flatMap((role) => {
    if (!followsFullAccess(role)) {
      return [];
    }
    const targetRevisionId = stableUuid(
      ['ontos.access.release.full-access', tenantId, role.role.id, release.id].join(':'),
    );
    const draft = planRoleCellEdit(role, compiled.success.cells, retiredCells(role), targetRevisionId);
    return draft === undefined ? [] : [draft];
  });
  // Every other role that still holds a retired capability loses exactly those cells and stays where it is.
  const retirements = changes.roles.flatMap((role) => {
    if (followsFullAccess(role)) {
      return [];
    }
    const targetRevisionId = stableUuid(
      ['ontos.access.release.retirement', tenantId, role.role.id, release.id].join(':'),
    );
    const draft = planRoleCellEdit(role, [], retiredCells(role), targetRevisionId);
    return draft === undefined ? [] : [{ catalogSnapshotId: role.revision.catalogSnapshotId, draft }];
  });
  yield* Effect.forEach(
    follows,
    (draft) =>
      Schema.decodeUnknownEffect(RoleCellEditSchema)(draft).pipe(
        Effect.flatMap((edit) =>
          store.recordRoleRevision({ catalogSnapshotId: release.id, decidedAt, edit, followsTemplate: true, scope }),
        ),
      ),
    { concurrency: 1, discard: true },
  );
  yield* Effect.forEach(
    retirements,
    ({ catalogSnapshotId, draft }) =>
      Schema.decodeUnknownEffect(RoleCellEditSchema)(draft).pipe(
        Effect.flatMap((edit) =>
          store.recordRoleRevision({ catalogSnapshotId, decidedAt, edit, retiresCapabilities: true, scope }),
        ),
      ),
    { concurrency: 1, discard: true },
  );
  yield* projection.reconcileTenant({ scope });
  return { followed: follows.length, retired: retirements.length };
});

/** What a failed follow reports: the failure's tag, and its reason when it is one of this step's own. */
const failureOf = (error: { readonly _tag: string }): string =>
  Schema.is(ReleaseFullAccessError)(error) ? `${error._tag}: ${error.reason}` : error._tag;

/** Every active Tenant's full-access roles followed to `release`, one report per Tenant. */
export const followReleaseFullAccess = Effect.fn('ReleaseFullAccess.follow')(function* followReleaseFullAccess(
  release: CatalogSnapshot,
  tenantIds: readonly string[],
) {
  return yield* Effect.forEach(
    tenantIds,
    (tenantId) =>
      followTenant(release, tenantId).pipe(
        Effect.map(({ followed, retired }): ReleaseFullAccessTenant => ({ followed, retired, tenantId })),
        Effect.catch((error: { readonly _tag: string }) =>
          Effect.succeed<ReleaseFullAccessTenant>({ failure: failureOf(error), followed: 0, retired: 0, tenantId }),
        ),
      ),
    { concurrency: 1 },
  );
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
