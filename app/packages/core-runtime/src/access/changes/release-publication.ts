import { Clock, DateTime, Effect, Result } from 'effect';

import { publicationScope } from './publication-scope.ts';
import type { AccessCatalogModule } from '../../authorization/access-declaration.ts';
import { releaseRefusal } from '../catalog/errors.ts';
import type { AccessCatalogReleaseError } from '../catalog/errors.ts';
import {
  buildAccessCatalogRelease,
  catalogReleaseDigest,
  catalogReleaseId,
  publishedBeforeFields,
  publishedEntriesOf,
  verifiedRelease,
} from '../catalog/release.ts';
import type { StoredRelease } from '../catalog/release.ts';
import { stableUuid } from '../catalog/stable-id.ts';
import { withOptional } from '../decision/optional.ts';
import { owedReleases, requireCompleteHandoff } from './handoff.ts';
import type { CatalogSnapshotId, RoleId } from '../ids.ts';
import { retiredKeysOf } from '../model.ts';
import type { AccessChangeItem, CatalogRetirement, CatalogSnapshot, CatalogSnapshotEntry } from '../model.ts';
import { diffCatalogSnapshots, lineageParents, sameCatalogEffect } from './catalog-diff.ts';
import type { CatalogChangeDraft } from './catalog-diff.ts';
import { blueprintChangeItems, changeItemIdentityKey, planChangeItems } from './items.ts';
import type { AccessChangesStoreError } from './persistence/errors/index.ts';
import { TenantIntentLoader } from '../intent/tenant-intent-loader.ts';
import { AccessReleasePublicationStore } from './persistence/publication-store.ts';
import type { AccessReleaseTenant, RecordedFieldPath } from './persistence/publication-store.ts';
import { AccessChangesStore } from './persistence/store.ts';
import { planReleaseRoles } from './release-roles.ts';
import { releaseProjectionIssueOf } from './prospective-projection.ts';

/*
 * The publication of a later release (#1553). Only the promotion job runs it, after the migrations:
 *
 *   1. the full approved Composition becomes the successor when canonical content changes;
 *   2. every tenant gets one pending Novinky item per change of every release published after the one
 *      it started on, for the modules it has installed.
 *
 * It grants nothing: no role, revision, assignment or decision is written. A release is global and
 * never rolled back; undoing what a tenant adopted is that tenant's own compensating decision. Every
 * step is idempotent, so an interrupted run is repaired by running it again. The first release of an
 * installation belongs to the tenant bootstrap, so nothing is published while none exists.
 */

export interface PublishAccessReleaseInput {
  readonly approvedCompositionRevision?: string;
  /** Plans and reports without publishing or recording anything. */
  readonly check?: boolean;
  /** Every module the promoted build declares. */
  readonly modules: readonly AccessCatalogModule[];
  /** Explicit retirements declared by the promoted build. */
  readonly retired?: readonly CatalogRetirement[];
  /** Operator-reviewed check results, never inferred from the live head. */
  readonly reviewedTransition?: {
    readonly approvedRevision: string;
    readonly missingFromBuild: readonly string[];
    readonly predecessorDigest: string;
    readonly successorDigest: string;
  };
  /**
   * What to do with a build that is not a plain successor. `refuse` (the default) fails when the
   * declarations equal a superseded release, which a run from an older build also produces. `keep`
   * leaves the current release in place, and only records the items still owed, for a build that does not
   * declare everything the current release does or that equals a superseded release; what such a build
   * declares differently is reported as `unpublished` or `heldAtCurrent`. `publish` rolls
   * forward to equal content as a new successor.
   */
  readonly superseded?: 'keep' | 'publish' | 'refuse';
}

/** A page whose administration admission the build declares differently from the current release (O88). */
export interface AdminAdmissionChange {
  /** Whether the build admits a company administrator to the tenant administration surface by it. */
  readonly admits: boolean;
  readonly key: string;
}

export interface AccessReleaseReport {
  /**
   * Admissions the build opens or closes. They are served from the running build's declarations, so they
   * are named for a kept release too, and most such pages belong to no installed module, so no tenant is
   * offered an item. An entry the current release recorded no admission for is not listed.
   */
  readonly adminAdmissionChanges: readonly AdminAdmissionChange[];
  /** Only a successor check plans every tenant against the candidate, including non-followers. */
  readonly candidateCheck?: {
    readonly frozenCount: number;
    readonly predecessorDigest: CatalogSnapshot['digest'];
    readonly predecessorId: CatalogSnapshotId;
    readonly successorDigest: CatalogSnapshot['digest'];
  };
  /** The current release after the run; absent while no tenant has been bootstrapped. */
  readonly catalogSnapshotId?: CatalogSnapshotId;
  /**
   * The tenants the compiler would refuse once the successor is the newest declaration, with the reason. A
   * role saved after the release, or an adoption, pins it, and a tenant that cannot reconcile then keeps
   * every revocation recorded but not projected until its roles are repaired.
   */
  readonly frozen: readonly { readonly issue: string; readonly tenantId: string }[];
  /**
   * Capabilities of a kept release that the build declares as an earlier release did, as a rollback does.
   * The current release's declaration stays in force.
   */
  readonly heldAtCurrent: readonly string[];
  readonly incompleteTenants: readonly string[];
  /** Current keys the build neither declares, succeeds by lineage, nor explicitly retires. */
  readonly missingFromBuild: readonly string[];
  /** `publication_required` is only reported by a check: the build differs from the current release. */
  readonly outcome: 'kept_current' | 'no_release_yet' | 'publication_required' | 'published' | 'unchanged';
  /** Items this run recorded; a repeated run records none. */
  readonly recordedItems: number;
  readonly tenants: number;
  /**
   * Capabilities a kept release does not serve as the build declares them: added ones, and existing ones
   * whose declaration no release has published. They reach no tenant until an operator publishes without
   * keeping.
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

const uncoveredKeys = (current: CatalogSnapshot, built: CatalogSnapshot): readonly string[] => {
  const covered = new Set<string>([
    ...built.entries.map(({ key }) => key),
    ...built.entries.flatMap(lineageParents),
    ...retiredKeysOf(built),
  ]);
  return current.entries.flatMap(({ key }) => (covered.has(key) ? [] : [key])).toSorted();
};

/**
 * The built entries as a release could have stored them: without each fact its entry of the same key does
 * not record. A release stored before a fact existed says nothing about it, so only this way can its
 * declarations equal a build that records it.
 */
const asRecordedBy = (
  release: CatalogSnapshot,
  built: readonly CatalogSnapshotEntry[],
): readonly CatalogSnapshotEntry[] => {
  const stored = new Map(release.entries.map((entry) => [entry.key, entry]));
  return built.map(({ admitsAdminSurface, searchAliasesRecorded, ...declared }) => {
    const earlier = stored.get(declared.key);
    return withOptional(
      withOptional(
        declared,
        'admitsAdminSurface',
        earlier?.admitsAdminSurface === undefined ? undefined : admitsAdminSurface,
      ),
      'searchAliasesRecorded',
      earlier?.searchAliasesRecorded === undefined ? undefined : searchAliasesRecorded,
    );
  });
};

const contentDigest = (snapshot: CatalogSnapshot) =>
  catalogReleaseDigest(snapshot.entries, undefined, snapshot.retired);

const declaresTheSame = (release: CatalogSnapshot, built: CatalogSnapshot): boolean =>
  contentDigest(release) === catalogReleaseDigest(asRecordedBy(release, built.entries), undefined, built.retired);

const adminAdmissionChanges = (current: CatalogSnapshot, built: CatalogSnapshot): readonly AdminAdmissionChange[] => {
  const released = new Map(current.entries.map((entry) => [entry.key, entry]));
  const declared = new Map(built.entries.map((entry) => [entry.key, entry]));
  return [...new Set([...released.keys(), ...declared.keys()])].toSorted().flatMap((key) => {
    const before = released.get(key);
    const unrecorded = before?.kind === 'admin' && before.admitsAdminSurface === undefined;
    const admits = declared.get(key)?.admitsAdminSurface === true;
    return unrecorded || admits === (before?.admitsAdminSurface === true) ? [] : [{ admits, key }];
  });
};

/**
 * Whether an earlier release is silent about an administration admission in which the current release and
 * the build differ. Such a release is no proof that the build's answer was ever published.
 */
const silentOnAdmission = (
  release: CatalogSnapshot,
  current: CatalogSnapshot,
  built: readonly CatalogSnapshotEntry[],
): boolean => {
  const serving = new Map(current.entries.map((entry) => [entry.key, entry]));
  const stored = new Map(release.entries.map((entry) => [entry.key, entry]));
  return built.some(({ admitsAdminSurface, key }) => {
    const recorded = serving.get(key)?.admitsAdminSurface;
    return (
      recorded !== undefined && recorded !== admitsAdminSurface && stored.get(key)?.admitsAdminSurface === undefined
    );
  });
};

/** What keeping the current release leaves different from the capabilities a build declares. */
const keptRelease = (releases: readonly CatalogSnapshot[], current: CatalogSnapshot, built: CatalogSnapshot) => {
  const serving = new Map(current.entries.map((entry) => [entry.key, entry]));
  const heldAtCurrent: string[] = [];
  const unpublished: string[] = [];
  for (const entry of built.entries) {
    const kept = serving.get(entry.key);
    if (kept !== undefined && sameCatalogEffect(kept, entry)) {
      continue;
    }
    const rolledBack =
      kept !== undefined &&
      releases.some(
        (release) =>
          !silentOnAdmission(release, current, [entry]) &&
          release.entries.some((earlier) => sameCatalogEffect(earlier, entry)),
      );
    (rolledBack ? heldAtCurrent : unpublished).push(entry.key);
  }
  return {
    heldAtCurrent: heldAtCurrent.toSorted(),
    outcome: 'kept_current',
    unpublished: unpublished.toSorted(),
  } as const;
};

/** The successor the build calls for, or why there is none. */
const planSuccessor = Effect.fn('AccessReleasePublication.planSuccessor')(function* planSuccessorEffect(
  input: PublishAccessReleaseInput,
  releases: readonly CatalogSnapshot[],
  current: CatalogSnapshot,
) {
  const built = buildAccessCatalogRelease({
    modules: input.modules,
    publishedAt: successorInstant(yield* Clock.currentTimeMillis, current),
    retired: input.retired ?? [],
  });
  if (Result.isFailure(built)) {
    return yield* built.failure;
  }
  const content = contentDigest(built.success);
  if (contentDigest(current) === content) {
    return {
      adminAdmissionChanges: [],
      heldAtCurrent: [],
      missingFromBuild: [],
      outcome: 'unchanged',
      unpublished: [],
    } as const;
  }
  const admissions = adminAdmissionChanges(current, built.success);
  const missingFromBuild = uncoveredKeys(current, built.success);
  // A run that keeps what is released never takes a capability away, so a build that lacks something
  // released is not published; what it declares differently is reported, because it reaches no tenant this way.
  if (input.superseded === 'keep' && missingFromBuild.length > 0) {
    return { ...keptRelease(releases, current, built.success), adminAdmissionChanges: admissions, missingFromBuild };
  }
  // A build that only records facts the current release lacks supersedes nothing earlier.
  const superseded =
    !declaresTheSame(current, built.success) &&
    releases.some(
      (release) =>
        !silentOnAdmission(release, current, built.success.entries) && declaresTheSame(release, built.success),
    );
  if (superseded && input.superseded !== 'publish') {
    return input.superseded === 'keep'
      ? { ...keptRelease(releases, current, built.success), adminAdmissionChanges: admissions, missingFromBuild }
      : yield* releaseRefusal(
          'access_catalog_release_superseded',
          `these declarations equal a release that ${current.id} superseded; publish them again explicitly`,
        );
  }
  // Content released before needs an identity of its own.
  const released = releases.some((release) => contentDigest(release) === content);
  const digest = released
    ? catalogReleaseDigest(built.success.entries, current.digest, built.success.retired)
    : content;
  const successor: CatalogSnapshot = { ...built.success, digest, id: catalogReleaseId(digest) };
  // A release whose changes cannot be listed is never published.
  const changes = diffCatalogSnapshots(current, successor);
  if (Result.isFailure(changes)) {
    return yield* changesRefusal(changes.failure);
  }
  return {
    adminAdmissionChanges: admissions,
    heldAtCurrent: [],
    missingFromBuild,
    outcome: 'published',
    successor,
    unpublished: [],
  } as const;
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

/** A change of a release as the handoff counts it: its release and identity, never the id an item was given. */
const changeOf = ({ capabilityKey, catalogSnapshotId, kind }: AccessChangeItem): string =>
  `${catalogSnapshotId}:${changeItemIdentityKey(kind, capabilityKey)}`;

/**
 * The items one tenant is owed: every release after the oldest one a role of it was saved against, except the
 * changes it already holds. The demo trunk's release activation recorded items under ids of its own, so a change
 * held under another id is the same item, as the handoff counts it, and is never written a second time.
 */
export const owedItemsOf = Effect.fn('AccessReleasePublication.owedItemsOf')(function* owedItemsOfEffect(
  tenantId: string,
  tenant: AccessReleaseTenant,
  releases: readonly CatalogSnapshot[],
) {
  const releasesById = new Map(releases.map((release) => [release.id, release]));
  const steps = owedReleases(tenant.revisions, releases);
  if (steps === null) {
    return yield* releaseRefusal('access_catalog_release_snapshot_refused', 'A Role pins an unavailable release');
  }
  const items = yield* Effect.forEach(steps, (step) => itemsOfRelease({ ...step, releasesById, tenant, tenantId }), {
    concurrency: 1,
  });
  const held = new Set(tenant.items.flatMap((item) => (item.tenantId === tenantId ? [changeOf(item)] : [])));
  return items.flat().filter((item) => !held.has(changeOf(item)));
});

const recordTenantItems = Effect.fn('AccessReleasePublication.recordTenantItems')(function* recordTenantItemsEffect(
  tenantId: string,
  tenant: AccessReleaseTenant,
  releases: readonly CatalogSnapshot[],
) {
  const publication = yield* AccessReleasePublicationStore;
  const items = yield* owedItemsOf(tenantId, tenant, releases);
  const count = yield* publication.recordItems(tenantId, items).pipe(Effect.mapError(storeRefusal));
  const persisted = yield* publication.loadTenant(tenantId);
  yield* requireCompleteHandoff(persisted, tenantId, persisted.installedModuleKeys, releases);
  return count;
});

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

const validateReview = Effect.fnUntraced(function* validateReviewInput(
  input: PublishAccessReleaseInput,
  current: CatalogSnapshot | undefined,
) {
  const review = input.reviewedTransition;
  if (
    review !== undefined &&
    (current === undefined ||
      input.check === true ||
      input.superseded === 'keep' ||
      input.superseded === 'publish' ||
      review.approvedRevision.trim().length === 0 ||
      review.approvedRevision !== input.approvedCompositionRevision)
  ) {
    return yield* releaseRefusal(
      'access_catalog_release_snapshot_refused',
      'Reviewed predecessor or approved revision changed',
    );
  }
  return yield* Effect.void;
});
const validateEdge = Effect.fnUntraced(function* validateReviewedEdge(
  input: PublishAccessReleaseInput,
  releases: readonly CatalogSnapshot[],
  current: CatalogSnapshot,
  planned: Effect.Success<ReturnType<typeof planSuccessor>>,
) {
  const review = input.reviewedTransition;
  if (review !== undefined) {
    // Replay only the reviewed edge. An unchanged build alone cannot prove which release it followed.
    const retry = current.digest === review.successorDigest;
    const prior = retry ? releases.slice(0, -1) : releases;
    const predecessor = prior.at(-1);
    if (
      predecessor?.digest !== review.predecessorDigest ||
      !verifiedRelease(predecessor, prior.at(-2)) ||
      (retry && planned.outcome !== 'unchanged')
    ) {
      return yield* releaseRefusal('access_catalog_release_snapshot_refused', 'Reviewed release history changed');
    }
    const candidate = retry ? yield* planSuccessor(input, prior, predecessor) : planned;
    const omissions = review.missingFromBuild.toSorted();
    if (
      candidate.outcome !== 'published' ||
      candidate.successor.digest !== review.successorDigest ||
      omissions.length === 0 ||
      omissions.length !== candidate.missingFromBuild.length ||
      omissions.some((key, index) => key !== candidate.missingFromBuild[index])
    ) {
      return yield* releaseRefusal(
        'access_catalog_release_declarations_refused',
        'Reviewed successor or omissions changed',
      );
    }
  }
  return yield* Effect.void;
});
const verifyHead = Effect.fnUntraced(function* verifyPublishedHead(
  history: readonly CatalogSnapshot[],
  expected: CatalogSnapshot,
  review: PublishAccessReleaseInput['reviewedTransition'],
) {
  const head = history.at(-1);

  if (
    head?.id !== expected.id ||
    (review !== undefined && history.at(-2)?.digest !== review.predecessorDigest) ||
    !verifiedRelease(head, history.at(-2)) ||
    head.digest !== expected.digest ||
    contentDigest(head) !== contentDigest(expected)
  ) {
    return yield* releaseRefusal(
      'access_catalog_release_snapshot_refused',
      'Published catalog readback does not match the candidate',
    );
  }
  return head;
});
export const publishAccessCatalogRelease = Effect.fn('AccessReleasePublication.publish')(
  function* publishAccessCatalogReleaseEffect(input: PublishAccessReleaseInput) {
    const store = yield* AccessChangesStore;
    const publication = yield* AccessReleasePublicationStore;
    const releases = yield* store
      .loadReleaseHistory(undefined, input.approvedCompositionRevision)
      .pipe(Effect.mapError(storeRefusal));
    const current = releases.at(-1);
    const review = input.reviewedTransition;
    yield* validateReview(input, current);
    if (current === undefined) {
      const empty: AccessReleaseReport = {
        adminAdmissionChanges: [],
        frozen: [],
        heldAtCurrent: [],
        incompleteTenants: [],
        missingFromBuild: [],
        outcome: 'no_release_yet',
        recordedItems: 0,
        tenants: 0,
        unpublished: [],
      };
      return empty;
    }
    if (!verifiedRelease(current, releases.at(-2))) {
      return yield* releaseRefusal(
        'access_catalog_release_snapshot_refused',
        'Published catalog identity does not match its stored entries',
      );
    }
    const [targets, planned] = yield* Effect.all(
      [publication.loadTenants().pipe(Effect.mapError(storeRefusal)), planSuccessor(input, releases, current)],
      { concurrency: 2 },
    );
    const successor = planned.outcome === 'published' ? planned.successor : undefined;
    yield* validateEdge(input, releases, current, planned);
    const tenantIds = targets.map(({ tenantId }) => tenantId);
    // A new release must be safe to adopt for every tenant. A retry only repairs active follows.
    const frozen = (yield* Effect.forEach(
      targets.filter(({ follows }) => successor !== undefined || follows),
      ({ tenantId }) =>
        publication.loadTenant(tenantId).pipe(
          Effect.mapError(storeRefusal),
          Effect.flatMap((tenant) => freezeOf(successor ?? current, tenantId, tenant, successor !== undefined)),
          Effect.map((issue) => (issue === undefined ? [] : [{ issue, tenantId }])),
        ),
      { concurrency: 1 },
    )).flat();
    if (input.check === true) {
      const pending = yield* Effect.forEach(
        tenantIds,
        (tenantId) =>
          publication.loadTenant(tenantId).pipe(
            Effect.flatMap((tenant) => requireCompleteHandoff(tenant, tenantId, tenant.installedModuleKeys, releases)),
            Effect.result,
          ),
        { concurrency: 1 },
      );
      const checked: AccessReleaseReport = {
        adminAdmissionChanges: planned.adminAdmissionChanges,
        catalogSnapshotId: current.id,
        frozen,
        heldAtCurrent: planned.heldAtCurrent,
        incompleteTenants: tenantIds.filter((_, index) => {
          const result = pending[index];
          return result === undefined || Result.isFailure(result);
        }),
        missingFromBuild: planned.missingFromBuild,
        outcome: planned.outcome === 'published' ? 'publication_required' : planned.outcome,
        recordedItems: 0,
        tenants: tenantIds.length,
        unpublished: planned.unpublished,
      };
      if (successor === undefined) {
        return checked;
      }
      return {
        ...checked,
        candidateCheck: {
          frozenCount: frozen.length,
          predecessorDigest: current.digest,
          predecessorId: current.id,
          successorDigest: successor.digest,
        },
      };
    }
    if (frozen.length > 0) {
      return yield* releaseRefusal(
        'access_catalog_release_tenants_would_freeze',
        `publishing would leave ${frozen.length} tenant(s) unable to reconcile, so a revocation would stay recorded but not projected: ${frozen
          .map(({ issue, tenantId }) => `${tenantId} (${issue.slice(0, 240)})`)
          .join('; ')}. Repair their roles before publishing`,
      );
    }
    if (successor !== undefined) {
      yield* store
        .publishSuccessor(
          withOptional(
            { expectedCurrentId: current.id, requireExactPredecessor: review !== undefined, snapshot: successor },
            'approvedCompositionRevision',
            input.approvedCompositionRevision,
          ),
        )
        .pipe(Effect.mapError(storeRefusal));
    }
    // A lost or stale global result cannot be downgraded to an isolated tenant failure.
    const history = yield* store
      .loadReleaseHistory(undefined, input.approvedCompositionRevision)
      .pipe(Effect.mapError(storeRefusal));
    const head = yield* verifyHead(history, successor ?? current, review);
    // A tenant may have bootstrapped on the predecessor while the operator was checking it.
    const recipients = (yield* publication.loadTenants().pipe(Effect.mapError(storeRefusal))).map(
      ({ tenantId }) => tenantId,
    );
    const recorded = yield* Effect.forEach(
      recipients,
      (tenantId) =>
        publication.loadTenant(tenantId).pipe(
          Effect.mapError(storeRefusal),
          Effect.flatMap((tenant) => recordTenantItems(tenantId, tenant, history)),
          // The report names the tenant only; its reason is what the operator acts on before a retry.
          Effect.tapError((error) =>
            Effect.logWarning('Novinky stay incomplete for a tenant', { reason: error.reason, tenantId }),
          ),
          Effect.result,
        ),
      { concurrency: 1 },
    );
    const report: AccessReleaseReport = {
      adminAdmissionChanges: planned.adminAdmissionChanges,
      catalogSnapshotId: head.id,
      frozen,
      heldAtCurrent: planned.heldAtCurrent,
      incompleteTenants: recipients.filter((_, index) => {
        const result = recorded[index];
        return result === undefined || Result.isFailure(result);
      }),
      missingFromBuild: planned.missingFromBuild,
      outcome: planned.outcome,
      recordedItems: recorded.reduce((total, result) => total + (Result.isSuccess(result) ? result.success : 0), 0),
      tenants: recipients.length,
      unpublished: planned.unpublished,
    };
    return report;
  },
);

export interface HistoricalFieldPathReport {
  readonly matchedReleases: readonly string[];
  /** The paths this run recorded, or would record when it only checks. */
  readonly paths: readonly RecordedFieldPath[];
  /** Releases with field groups and no recorded paths: reads of their parents stay unavailable. */
  readonly unrecordedReleases: readonly string[];
}

const isFieldEntry = ({ kind }: CatalogSnapshotEntry) => kind === 'field_read' || kind === 'field_write';

const fieldEntriesWithoutPaths = (release: StoredRelease) =>
  release.entries.filter((entry) => isFieldEntry(entry) && entry.fields === undefined);

const publishedWithoutPaths = (release: StoredRelease): boolean => {
  const groups = publishedEntriesOf(release).filter(isFieldEntry);
  return groups.length > 0 && groups.every(({ fields }) => fields === undefined);
};

/**
 * Releases published before releases carried `fields` name their field groups without saying which paths
 * each governed, and they are immutable. The operator supplies the declarations of a build that published
 * them; a release takes its paths only when those declarations reproduce its stored digest. The digest of
 * such a release covers everything but the paths, so the operator vouches for those: `check` lists them
 * first. They are read as the release's own, so a Role pinned on it keeps the effect it was reviewed with.
 * A group's paths are recorded once; a later file never extends them.
 */
export const recordHistoricalFieldPaths = Effect.fn('AccessReleasePublication.recordHistoricalFieldPaths')(
  function* recordHistoricalFieldPathsEffect(input: {
    readonly check: boolean;
    readonly modules: readonly AccessCatalogModule[];
  }) {
    const store = yield* AccessChangesStore;
    const publication = yield* AccessReleasePublicationStore;
    const releases = yield* store.loadReleaseHistory().pipe(Effect.mapError(storeRefusal));
    const lacking = releases.filter(publishedWithoutPaths);
    // The digest does not cover the publication instant, so any instant compiles the same entries.
    const built = buildAccessCatalogRelease({
      modules: input.modules,
      publishedAt: DateTime.toDateUtc(DateTime.makeUnsafe(0)),
    });
    if (Result.isFailure(built)) {
      return yield* built.failure;
    }
    const declared = built.success.entries;
    const matched = lacking.filter((release) => publishedBeforeFields(release, declared));
    const matchedReleases = new Set(matched.map(({ id }) => id));
    const unrecordedReleases = lacking.flatMap((release) =>
      matchedReleases.has(release.id) || fieldEntriesWithoutPaths(release).length === 0 ? [] : [release.id],
    );
    if (matched.length === 0) {
      return yield* releaseRefusal(
        'access_catalog_release_declarations_refused',
        `These declarations did not produce any release that lacks field paths; nothing was recorded. Releases still without paths: ${unrecordedReleases.join(', ') || 'none'}.`,
      );
    }
    const declaredPaths = new Map(declared.map(({ fields, key }) => [key, fields ?? []]));
    const paths = matched.flatMap((release) =>
      fieldEntriesWithoutPaths(release).flatMap(({ key }) =>
        (declaredPaths.get(key) ?? []).map((fieldPath) => ({
          capabilityKey: key,
          catalogSnapshotId: release.id,
          fieldPath,
        })),
      ),
    );
    if (!input.check) {
      yield* publication.recordFieldPaths(paths).pipe(Effect.mapError(storeRefusal));
    }
    return {
      matchedReleases: [...matchedReleases],
      paths,
      unrecordedReleases,
    } satisfies HistoricalFieldPathReport;
  },
);
