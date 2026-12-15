import { Clock, DateTime, Effect, Result, Schema } from 'effect';

import { TrustedPrincipalContextSchema } from '../../actions/principal-context.ts';
import type { AccessCatalogModule } from '../../authorization/access-declaration.ts';
import type { OperationalScope } from '../../operations/context.ts';
import { releaseRefusal } from '../catalog/errors.ts';
import type { AccessCatalogReleaseError } from '../catalog/errors.ts';
import { buildAccessCatalogRelease, catalogReleaseDigest, catalogReleaseId } from '../catalog/release.ts';
import { stableUuid } from '../catalog/stable-id.ts';
import { ModuleKeySchema } from '../ids.ts';
import type { CatalogSnapshotId, RoleId } from '../ids.ts';
import type { AccessChangeItem, CatalogRetirement, CatalogSnapshot } from '../model.ts';
import { retiredKeysOf } from '../model.ts';
import { diffCatalogSnapshots, lineageParents } from './catalog-diff.ts';
import type { CatalogChangeDraft } from './catalog-diff.ts';
import { blueprintChangeItems, changeItemIdentityKey, planChangeItems } from './items.ts';
import type { AccessChangesStoreError } from './persistence/errors/index.ts';
import { TenantIntentLoader } from '../intent/tenant-intent-loader.ts';
import { AccessReleasePublicationStore } from './persistence/publication-store.ts';
import type { AccessReleaseTenant } from './persistence/publication-store.ts';
import { AccessChangesStore } from './persistence/store.ts';
import { planReleaseRoles } from './release-roles.ts';
import { releaseProjectionIssueOf } from './prospective-projection.ts';

/*
 * The publication of a later release (#1553). Only the promotion job runs it, after the migrations:
 *
 *   1. the composition's declarations of every module a tenant has installed, or that the current
 *      release already carries, become the successor release when their content differs;
 *   2. every tenant gets one pending Novinky item per change of every release published after the one
 *      it started on, for the modules it has installed.
 *
 * It grants nothing: no role, revision, assignment or decision is written. A release is global and
 * never rolled back; undoing what a tenant adopted is that tenant's own compensating decision. Every
 * step is idempotent, so an interrupted run is repaired by running it again. The first release of an
 * installation belongs to the tenant bootstrap, so nothing is published while none exists.
 */

export interface PublishAccessReleaseInput {
  /**
   * Tenants that may be left unable to reconcile by the release (see `frozen`), named on purpose. A tenant
   * the release would freeze that is not named here refuses the publication.
   */
  readonly acceptFrozen?: readonly string[];
  /** Plans and reports without publishing or recording anything. */
  readonly check?: boolean;
  /** Every module the promoted build declares. */
  readonly modules: readonly AccessCatalogModule[];
  /** Explicit retirements declared by the promoted build. */
  readonly retired?: readonly CatalogRetirement[];
  /**
   * What to do with a build that is not a plain successor. `refuse` (the default) fails when the
   * declarations equal a superseded release, which a run from an older build also produces. `keep`
   * leaves the current release in place, and only records the items still owed, for a build that does not
   * declare everything the current release does or that equals a superseded release; what such a build adds
   * is reported as `unpublished`. `publish` rolls
   * forward to equal content as a new successor.
   */
  readonly superseded?: 'keep' | 'publish' | 'refuse';
}

export interface AccessReleaseReport {
  /** The current release after the run; absent while no tenant has been bootstrapped. */
  readonly catalogSnapshotId?: CatalogSnapshotId;
  /**
   * The tenants the compiler would refuse once the successor is the newest declaration, with the reason. A
   * role saved after the release, or an adoption, pins it, and a tenant that cannot reconcile then keeps
   * every revocation recorded but not projected until its roles are repaired.
   */
  readonly frozen: readonly { readonly issue: string; readonly tenantId: string }[];
  /** `publication_required` is only reported by a check: the build differs from the current release. */
  readonly outcome: 'kept_current' | 'no_release_yet' | 'publication_required' | 'published' | 'unchanged';
  /** Items this run recorded; a repeated run records none. */
  readonly recordedItems: number;
  readonly tenants: number;
  /**
   * Capabilities the build declares that the current release does not, when the current release was kept
   * anyway because the build also lacks something released. They reach no tenant until an operator
   * publishes without keeping.
   */
  readonly unpublished: readonly string[];
}

const storeRefusal = (error: AccessChangesStoreError): AccessCatalogReleaseError =>
  releaseRefusal('access_catalog_release_store_refused', `${error.code}: ${error.reason}`);

const changesRefusal = (error: { readonly code: string; readonly reason: string }): AccessCatalogReleaseError =>
  releaseRefusal('access_catalog_release_declarations_refused', `${error.code}: ${error.reason}`);

/** The instant of a successor: now, and never at or before the release it succeeds. */
const successorInstant = (millis: number, current: CatalogSnapshot): Date =>
  DateTime.toDateUtc(DateTime.makeUnsafe(Math.max(millis, current.publishedAt.getTime() + 1)));

/**
 * Whether a build still declares every capability of a release, directly or as the named successor of
 * a rename or split, or explicitly retires it. A build that silently drops something may be older; only a
 * person's explicit run publishes that.
 */
const declaresEverythingOf = (current: CatalogSnapshot, built: CatalogSnapshot): boolean => {
  const covered = new Set<string>([
    ...built.entries.map(({ key }) => key),
    ...built.entries.flatMap(lineageParents),
    ...retiredKeysOf(built),
  ]);
  return current.entries.every(({ key }) => covered.has(key));
};

/** The capabilities a build declares that a release does not. */
const additionsOf = (current: CatalogSnapshot, built: CatalogSnapshot): readonly string[] => {
  const released = new Set(current.entries.map(({ key }) => key));
  return built.entries.flatMap(({ key }) => (released.has(key) ? [] : [key])).toSorted();
};

/** The successor the build calls for, or why there is none. */
const planSuccessor = Effect.fn('AccessReleasePublication.planSuccessor')(function* planSuccessorEffect(
  input: PublishAccessReleaseInput,
  releases: readonly CatalogSnapshot[],
  current: CatalogSnapshot,
  installedModuleKeys: ReadonlySet<string>,
) {
  const moduleKeys = new Set<string>([...installedModuleKeys, ...current.entries.map(({ moduleKey }) => moduleKey)]);
  const releasedModuleKeys = yield* Schema.decodeUnknownEffect(Schema.Array(ModuleKeySchema))(
    [...moduleKeys].toSorted(),
  ).pipe(Effect.mapError((issue) => releaseRefusal('access_catalog_release_declarations_refused', issue.message)));
  const built = buildAccessCatalogRelease({
    installedModuleKeys: releasedModuleKeys,
    modules: input.modules,
    publishedAt: successorInstant(yield* Clock.currentTimeMillis, current),
    retired: input.retired ?? [],
  });
  if (Result.isFailure(built)) {
    return yield* built.failure;
  }
  const content = built.success.digest;
  if (catalogReleaseDigest(current.entries, undefined, current.retired) === content) {
    return { outcome: 'unchanged', unpublished: [] } as const;
  }
  // A run that keeps what is released never silently takes a capability away. A build that lacks something
  // released is not published; what it adds is reported, because it reaches no tenant this way.
  if (input.superseded === 'keep' && !declaresEverythingOf(current, built.success)) {
    return { outcome: 'kept_current', unpublished: additionsOf(current, built.success) } as const;
  }
  const superseded = releases.some(
    (release) => catalogReleaseDigest(release.entries, undefined, release.retired) === content,
  );
  if (superseded && input.superseded !== 'publish') {
    return input.superseded === 'keep'
      ? ({ outcome: 'kept_current', unpublished: additionsOf(current, built.success) } as const)
      : yield* releaseRefusal(
          'access_catalog_release_superseded',
          `these declarations equal a release that ${current.id} superseded; publish them again explicitly`,
        );
  }
  const digest = superseded
    ? catalogReleaseDigest(built.success.entries, current.digest, built.success.retired)
    : content;
  const successor: CatalogSnapshot = { ...built.success, digest, id: catalogReleaseId(digest) };
  // A release whose changes cannot be listed is never published.
  const changes = diffCatalogSnapshots(current, successor);
  if (Result.isFailure(changes)) {
    return yield* changesRefusal(changes.failure);
  }
  return { outcome: 'published', successor, unpublished: [] } as const;
});

interface TenantItemsRequest {
  readonly previous: CatalogSnapshot;
  readonly release: CatalogSnapshot;
  readonly releasesById: ReadonlyMap<string, CatalogSnapshot>;
  readonly tenant: AccessReleaseTenant;
  readonly tenantId: string;
}

/**
 * The roles that still hold every capability the release they started on named, as far as this release
 * still declares it. A role narrowed since, or created empty, is not among them whatever it is called.
 */
const wholeCatalogRoles = (
  tenant: AccessReleaseTenant,
  release: CatalogSnapshot,
  releasesById: ReadonlyMap<string, CatalogSnapshot>,
): ReadonlySet<RoleId> => {
  const declared = new Set(release.entries.map(({ key }) => key));
  return new Set(
    tenant.roles.flatMap(({ revision, role }) => {
      const first = tenant.revisions
        .filter(({ roleId }) => roleId === role.id)
        .toSorted((left, right) => left.revision - right.revision)
        .at(0);
      const started = first === undefined ? undefined : releasesById.get(first.catalogSnapshotId);
      const keys = (started?.entries ?? []).flatMap(({ key }) => (declared.has(key) ? [key] : []));
      const held = new Set(revision.cells.map(({ capabilityKey }) => capabilityKey));
      return keys.length > 0 && keys.every((key) => held.has(key)) ? [role.id] : [];
    }),
  );
};

const itemsOfRelease = Effect.fn('AccessReleasePublication.itemsOfRelease')(function* itemsOfReleaseEffect({
  previous,
  release,
  releasesById,
  tenant,
  tenantId,
}: TenantItemsRequest): Effect.fn.Return<readonly AccessChangeItem[], AccessCatalogReleaseError> {
  const diff = diffCatalogSnapshots(previous, release);
  if (Result.isFailure(diff)) {
    return yield* changesRefusal(diff.failure);
  }
  const installed = (draft: CatalogChangeDraft) => tenant.installedModuleKeys.has(draft.entry.moduleKey);
  const blueprints = blueprintChangeItems({
    drafts: diff.success.filter(installed),
    entries: release.entries,
    roles: tenant.roles,
    wholeCatalogRoleIds: wholeCatalogRoles(tenant, release, releasesById),
  });
  if (Result.isFailure(blueprints)) {
    return yield* changesRefusal(blueprints.failure);
  }
  const plan = planChangeItems({
    // The affected holders are previewed when a person reads the item, never at publication.
    assignments: [],
    blueprints: blueprints.success,
    catalogSnapshotId: release.id,
    createdAt: release.publishedAt,
    // The same change of the same release is the same item in every run.
    itemIds: new Map(
      blueprints.success.map(({ capabilityKey, kind }) => {
        const identity = changeItemIdentityKey(kind, capabilityKey);
        return [identity, stableUuid(`ontos.access.changes.item:${tenantId}:${release.id}:${identity}`)];
      }),
    ),
    tenantId,
  });
  if (Result.isFailure(plan)) {
    return yield* changesRefusal(plan.failure);
  }
  return plan.success.items;
});

/** The items one tenant is still owed: every release after the oldest one a role of it was saved against. */
const recordTenantItems = Effect.fn('AccessReleasePublication.recordTenantItems')(function* recordTenantItemsEffect(
  tenantId: string,
  tenant: AccessReleaseTenant,
  releases: readonly CatalogSnapshot[],
) {
  const publication = yield* AccessReleasePublicationStore;
  const order = new Map<string, number>(releases.map(({ id }, index) => [id, index]));
  const releasesById = new Map(releases.map((release) => [release.id, release]));
  // A tenant without a role holds no configuration to change; its bootstrap pins the current release.
  const started = Math.min(
    releases.length,
    ...tenant.revisions.map(({ catalogSnapshotId }) => order.get(catalogSnapshotId) ?? releases.length),
  );
  const steps = releases.slice(started + 1).flatMap((release, offset) => {
    const previous = releases[started + offset];
    return previous === undefined ? [] : [{ previous, release, releasesById, tenant, tenantId }];
  });
  const items = yield* Effect.forEach(steps, itemsOfRelease, { concurrency: 1 });
  return yield* publication.recordItems(tenantId, items.flat()).pipe(Effect.mapError(storeRefusal));
});

/** The identity the planner reads under; no person of any tenant. */
const PUBLICATION_ACTOR = '00000000-0000-4000-8000-000000000a11';

/** Nobody acts here: reading a tenant's intent needs a request scope, and the planner writes nothing. */
const publicationScope = (tenantId: string) =>
  Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
    authBindingId: PUBLICATION_ACTOR,
    authContextRef: 'job:access-catalog-publication',
    authMethod: 'session',
    principalId: PUBLICATION_ACTOR,
    tenantId,
  }).pipe(
    Effect.map((context) => ({ ...context, correlationId: 'access-catalog-publication' }) satisfies OperationalScope),
    Effect.mapError((issue) => releaseRefusal('access_catalog_release_declarations_refused', issue.message)),
  );

/** Check the follow on every run and the newest declaration only when publishing a successor. */
const freezeOf = Effect.fn('AccessReleasePublication.freezeOf')(function* freezeOfEffect(
  successor: CatalogSnapshot,
  tenantId: string,
  tenant: AccessReleaseTenant,
  publishing: boolean,
) {
  const loader = yield* TenantIntentLoader;
  const scope = yield* publicationScope(tenantId);
  const intent = yield* loader
    .loadProjection(scope)
    .pipe(
      Effect.mapError((error) =>
        releaseRefusal('access_catalog_release_store_refused', `tenant ${tenantId}: ${error.code}: ${error.reason}`),
      ),
    );
  const plan = planReleaseRoles(successor, tenant.roles, intent);
  if (Result.isFailure(plan)) {
    return yield* releaseRefusal('access_catalog_release_declarations_refused', `tenant ${tenantId}: ${plan.failure}`);
  }
  const edits = [...plan.success.follows, ...plan.success.retirements].map(({ catalogSnapshotId, edit }) => ({
    ...edit,
    catalogSnapshotId,
  }));
  return releaseProjectionIssueOf({ catalog: successor, edits, intent, publishing });
});

export const publishAccessCatalogRelease = Effect.fn('AccessReleasePublication.publish')(
  function* publishAccessCatalogReleaseEffect(input: PublishAccessReleaseInput) {
    const store = yield* AccessChangesStore;
    const publication = yield* AccessReleasePublicationStore;
    const releases = yield* store.loadReleaseHistory().pipe(Effect.mapError(storeRefusal));
    const current = releases.at(-1);
    if (current === undefined) {
      const empty: AccessReleaseReport = {
        frozen: [],
        outcome: 'no_release_yet',
        recordedItems: 0,
        tenants: 0,
        unpublished: [],
      };
      return empty;
    }
    const targets = yield* publication.loadTenants().pipe(Effect.mapError(storeRefusal));
    const tenants = yield* Effect.forEach(
      targets,
      ({ follows, tenantId }) =>
        publication.loadTenant(tenantId).pipe(
          Effect.mapError(storeRefusal),
          Effect.map((tenant) => ({ follows, tenant, tenantId })),
        ),
      { concurrency: 1 },
    );
    const planned = yield* planSuccessor(
      input,
      releases,
      current,
      new Set(tenants.flatMap(({ tenant }) => [...tenant.installedModuleKeys])),
    );
    const successor = planned.outcome === 'published' ? planned.successor : undefined;
    // A new release must be safe to adopt for every tenant. A retry only repairs active follows.
    const frozen = (yield* Effect.forEach(
      tenants.filter(({ follows }) => successor !== undefined || follows),
      ({ tenant, tenantId }) =>
        freezeOf(successor ?? current, tenantId, tenant, successor !== undefined).pipe(
          Effect.map((issue) => (issue === undefined ? [] : [{ issue, tenantId }])),
        ),
      { concurrency: 1 },
    )).flat();
    if (input.check === true) {
      const checked: AccessReleaseReport = {
        catalogSnapshotId: current.id,
        frozen,
        outcome: planned.outcome === 'published' ? 'publication_required' : planned.outcome,
        recordedItems: 0,
        tenants: tenants.length,
        unpublished: planned.unpublished,
      };
      return checked;
    }
    const accepted = new Set<string>(input.acceptFrozen);
    const refused = frozen.filter(({ tenantId }) => !accepted.has(tenantId));
    if (refused.length > 0) {
      return yield* releaseRefusal(
        'access_catalog_release_tenants_would_freeze',
        `publishing would leave ${refused.length} tenant(s) unable to reconcile, so a revocation would stay recorded but not projected: ${refused
          .map(({ issue, tenantId }) => `${tenantId} (${issue.slice(0, 240)})`)
          .join('; ')}. Repair their roles first, or name them to accept it`,
      );
    }
    if (successor !== undefined) {
      yield* store
        .publishCatalog({ expectedCurrentId: current.id, snapshot: successor })
        .pipe(Effect.mapError(storeRefusal));
    }
    const history = successor === undefined ? releases : [...releases, successor];
    const recorded = yield* Effect.forEach(
      tenants,
      ({ tenant, tenantId }) => recordTenantItems(tenantId, tenant, history),
      { concurrency: 1 },
    );
    const report: AccessReleaseReport = {
      catalogSnapshotId: (successor ?? current).id,
      frozen,
      outcome: planned.outcome,
      recordedItems: recorded.reduce((total, count) => total + count, 0),
      tenants: tenants.length,
      unpublished: planned.unpublished,
    };
    return report;
  },
);
