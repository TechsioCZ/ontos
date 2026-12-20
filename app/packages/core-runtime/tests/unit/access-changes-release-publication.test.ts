import { DateTime, Effect, Layer, Result, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import type { AccessCatalogModule, AccessDeclarationInput } from '../../src/authorization/access-declaration.ts';
import { buildAccessCatalogRelease, catalogReleaseDigest, catalogReleaseId } from '../../src/access/catalog/release.ts';
import { stableUuid } from '../../src/access/catalog/stable-id.ts';
import { requireCompleteHandoff } from '../../src/access/changes/handoff.ts';
import { changeItemIdentityKey } from '../../src/access/changes/items.ts';
import { storeUnavailable } from '../../src/access/changes/persistence/errors/index.ts';
import { AccessReleasePublicationStore } from '../../src/access/changes/persistence/publication-store.ts';
import { AccessChangesStore } from '../../src/access/changes/persistence/store.ts';
import { owedItemsOf, publishAccessCatalogRelease } from '../../src/access/changes/release-publication.ts';
import type { PublishAccessReleaseInput } from '../../src/access/changes/release-publication.ts';
import { TenantIntentLoader } from '../../src/access/intent/tenant-intent-loader.ts';
import { AccessChangeItemIdSchema, CapabilityKeySchema, ModuleKeySchema } from '../../src/access/ids.ts';
import { RoleRevisionSchema } from '../../src/access/model.ts';
import type { AccessChangeItem, CatalogSnapshot } from '../../src/access/model.ts';
import { assetMetadataRead } from '../../src/generated-reads/asset-metadata.ts';
import { confirmAssetAction } from '../../src/modules/actions/confirm-asset.action.ts';
import { renameDisplayFilenameAction } from '../../src/modules/actions/rename-display-filename.action.ts';
import { uploadAssetAction } from '../../src/modules/actions/upload-asset.action.ts';
import { defineTenantModuleEntrypoint } from '../../src/modules/module-entrypoint.ts';

/*
 * What the publication job decides about the next release, over a history held in memory. Releases stored
 * before a fact was recorded carry the same declarations as a build that records it, so they are compared
 * without that fact and their own digests are never rewritten.
 */

const LIST = 'billing.invoices.invoice.list';
const AGENTS = 'shell-super-app.access-admin.agents';

const invoices = (risk: 'routine' | 'sensitive'): AccessCatalogModule => ({
  descriptors: [
    {
      accessDeclaration: {
        key: LIST,
        kind: 'read',
        modes: ['run'],
        placement: { group: 'invoices', level: 'basic' },
        risk,
        selectors: [],
      },
      accessFieldGroups: [
        {
          fieldClass: 'margins',
          fields: ['margins.gross'],
          key: `${LIST}.margins`,
          kind: 'field_read',
          modes: ['run'],
          placement: { group: 'invoices', level: 'extended' },
          risk: 'sensitive',
          selectors: [],
        },
      ],
      entrypoint: defineTenantModuleEntrypoint({
        access: 'read',
        authorization: { kind: 'protected' },
        entrypointKey: 'billing.invoices.api.list',
        moduleKey: 'billing.invoices',
        role: 'api',
      }),
    },
  ],
  moduleId: 'billing.invoices',
  searchAliasesRecorded: true,
});

const shell = (overrides: Partial<AccessDeclarationInput> = {}): AccessCatalogModule => ({
  descriptors: [
    {
      accessDeclaration: {
        key: AGENTS,
        kind: 'admin',
        modes: ['run'],
        placement: { group: 'access', level: 'manage' },
        risk: 'sensitive',
        selectors: [],
        ...overrides,
      },
      entrypoint: defineTenantModuleEntrypoint({
        access: 'read',
        authorization: { kind: 'protected' },
        entrypointKey: 'shell-super-app.page.access-agents',
        moduleKey: 'shell-super-app',
        role: 'page',
      }),
    },
  ],
  moduleId: 'shell-super-app',
});

/** A release's Core Media module: the real upload, confirm, rename and metadata read declarations. */
const mediaModule: AccessCatalogModule = {
  descriptors: [
    uploadAssetAction.descriptor,
    confirmAssetAction.descriptor,
    renameDisplayFilenameAction.descriptor,
    assetMetadataRead.descriptor,
  ].flatMap((descriptor) =>
    descriptor.accessDeclaration === undefined
      ? []
      : [{ accessDeclaration: descriptor.accessDeclaration, entrypoint: descriptor.entrypoint }],
  ),
  moduleId: 'core.media',
};

const FIRST = [invoices('routine'), shell({ admitsAdminSurface: true })];
const SECOND = [invoices('sensitive'), shell({ admitsAdminSurface: true })];

const releaseAt = (modules: readonly AccessCatalogModule[], day: number): CatalogSnapshot =>
  Result.getOrThrow(
    buildAccessCatalogRelease({
      modules,
      publishedAt: DateTime.toDateUtc(DateTime.makeUnsafe(`2026-11-0${day}T09:00:00Z`)),
    }),
  );

/** The release a binary without the two facts stored for these declarations. */
const storedWithoutFacts = (modules: readonly AccessCatalogModule[], day: number): CatalogSnapshot => {
  const release = releaseAt(modules, day);
  const entries = release.entries.map(
    ({ admitsAdminSurface: _admits, searchAliasesRecorded: _aliases, ...stored }) => stored,
  );
  const digest = catalogReleaseDigest(entries);
  return { ...release, digest, entries, id: catalogReleaseId(digest) };
};

const storesOver = (history: CatalogSnapshot[], loseReply = false) =>
  Layer.mergeAll(
    Layer.mock(AccessChangesStore, {
      loadReleaseHistory: () => Effect.sync(() => [...history]),
      publishSuccessor: ({ expectedCurrentId, requireExactPredecessor, snapshot }) =>
        Effect.sync(() => {
          if (loseReply) {
            expect(requireExactPredecessor).toBe(true);
            expect(expectedCurrentId).toBe(history.at(-1)?.id);
          }
          history.push(snapshot);
          return { catalogSnapshotId: snapshot.id, inserted: true };
        }).pipe(
          Effect.flatMap((result) =>
            loseReply ? Effect.fail(storeUnavailable('lost commit reply')) : Effect.succeed(result),
          ),
        ),
    }),
    Layer.mock(AccessReleasePublicationStore, {
      loadTenants: () => Effect.succeed([]),
      recordFieldPaths: () => Effect.void,
    }),
    Layer.mock(TenantIntentLoader, {}),
  );

const publishOver = Effect.fnUntraced(function* publishOverHistory(
  history: CatalogSnapshot[],
  modules: readonly AccessCatalogModule[],
  options: Pick<
    PublishAccessReleaseInput,
    'approvedCompositionRevision' | 'check' | 'retired' | 'reviewedTransition' | 'superseded'
  > = {},
  failAfterPublish = false,
) {
  const stores = yield* Layer.build(storesOver(history, failAfterPublish));
  return yield* publishAccessCatalogRelease({ ...options, modules }).pipe(Effect.provideContext(stores));
}, Effect.scoped);

const history = () => [storedWithoutFacts(FIRST, 1), storedWithoutFacts(SECOND, 2)];

it.effect('reports exact omissions separately from unpublished additions without changing the keep verdict', () =>
  Effect.gen(function* missingDeclarations() {
    const predecessor = releaseAt(FIRST, 1);
    const releases = [predecessor];
    const reviewed = yield* publishOver(releases, [invoices('routine')], { check: true });
    expect(reviewed.candidateCheck).toEqual({
      frozenCount: 0,
      predecessorDigest: predecessor.digest,
      predecessorId: predecessor.id,
      successorDigest: releaseAt([invoices('routine')], 2).digest,
    });
    const replacement = `${AGENTS}-new`;
    for (const check of [true, false]) {
      const options = { check, superseded: 'keep' } as const;
      const held = yield* publishOver(releases, [invoices('routine')], options);
      expect(held.candidateCheck).toBeUndefined();
      expect(held).toMatchObject({
        missingFromBuild: [AGENTS],
        outcome: 'kept_current',
        unpublished: [],
      });
      expect(
        yield* publishOver(releases, [shell({ key: replacement, lineage: { renamedFrom: [AGENTS] } })], options),
      ).toMatchObject({
        missingFromBuild: [LIST, `${LIST}.margins`],
        outcome: 'kept_current',
        unpublished: [replacement],
      });
    }
    expect(releases).toHaveLength(1);
  }),
);

it.effect('keeps the existing Core Media forward, guarded removal and ordinary omission paths', () =>
  Effect.gen(function* coreMediaPublication() {
    const releases = [releaseAt(FIRST, 1)];
    const withMedia = [...FIRST, mediaModule];
    expect((yield* publishOver(releases, withMedia, { superseded: 'keep' })).outcome).toBe('published');
    expect((yield* publishOver(releases, withMedia)).outcome).toBe('unchanged');
    const held = yield* publishOver(releases, SECOND, { superseded: 'keep' });
    expect(held.outcome).toBe('kept_current');
    expect(held.missingFromBuild).toHaveLength(4);
    expect(releases).toHaveLength(2);
    expect((yield* publishOver(releases, SECOND)).outcome).toBe('published');
    expect(releases).toHaveLength(3);
  }),
);

it.effect('binds omission publication to the reviewed head even when a competing release omits the same keys', () =>
  Effect.gen(function* reviewedPublication() {
    const releases = [releaseAt(FIRST, 1)];
    const modules = [shell()];
    const approvedCompositionRevision = 'approved';
    const checked = yield* publishOver(releases, modules, { approvedCompositionRevision, check: true });
    const reviewedTransition = {
      approvedRevision: approvedCompositionRevision,
      missingFromBuild: checked.missingFromBuild.toReversed(),
      predecessorDigest: checked.candidateCheck?.predecessorDigest ?? '',
      successorDigest: checked.candidateCheck?.successorDigest ?? '',
    };
    const exact = { approvedCompositionRevision, reviewedTransition };
    for (const options of [
      { ...exact, reviewedTransition: { ...reviewedTransition, successorDigest: 'wrong' } },
      { ...exact, approvedCompositionRevision: 'other' },
      { ...exact, reviewedTransition: { ...reviewedTransition, missingFromBuild: [LIST, LIST] } },
    ]) {
      yield* Effect.flip(publishOver(releases, modules, options));
      expect(releases).toHaveLength(1);
    }
    const concurrent = [...releases, releaseAt(SECOND, 2)];
    expect(yield* Effect.flip(publishOver(concurrent, modules, exact))).toMatchObject({
      code: 'access_catalog_release_snapshot_refused',
    });
    expect(concurrent).toHaveLength(2);
    expect((yield* publishOver([...releases], modules, { approvedCompositionRevision })).outcome).toBe('published');
    yield* Effect.flip(publishOver(releases, [shell({ admitsAdminSurface: true })], exact));
    const failed = yield* Effect.flip(publishOver(releases, modules, exact, true));
    expect(failed.code).toBe('access_catalog_release_store_refused');
    expect(releases).toHaveLength(2);
    yield* Effect.flip(publishOver(releases, modules, { ...exact, approvedCompositionRevision: 'stale' }));
    yield* Effect.flip(
      publishOver(releases, modules, {
        ...exact,
        reviewedTransition: { ...reviewedTransition, missingFromBuild: [LIST] },
      }),
    );
    yield* Effect.flip(publishOver([], modules, exact));
    yield* Effect.flip(publishOver(releases.slice(1), modules, exact));
    yield* Effect.flip(publishOver([...releases, releaseAt(SECOND, 3)], modules, exact));
    yield* Effect.flip(publishOver([releaseAt(SECOND, 1), ...releases.slice(1)], modules, exact));
    expect(yield* publishOver(releases, modules, exact)).toMatchObject({
      catalogSnapshotId: releases.at(-1)?.id,
      outcome: 'unchanged',
    });
    expect(releases).toHaveLength(2);
  }),
);

it.effect('allows approved successors with lineage or explicit retirement and checks without writing', () =>
  Effect.gen(function* coveredDeclarations() {
    for (const lineage of [{ renamedFrom: [AGENTS] }, { splitFrom: AGENTS }] as const) {
      const releases = [releaseAt(FIRST, 1)];
      const modules = [invoices('routine'), shell({ key: `${AGENTS}-new`, lineage })];
      const options = { approvedCompositionRevision: 'approved', superseded: 'keep' } as const;
      expect(yield* publishOver(releases, modules, { ...options, check: true })).toMatchObject({
        missingFromBuild: [],
        outcome: 'publication_required',
      });
      expect(releases).toHaveLength(1);
      expect(yield* publishOver(releases, modules, options)).toMatchObject({
        missingFromBuild: [],
        outcome: 'published',
      });
      expect(yield* publishOver(releases, modules, options)).toMatchObject({
        missingFromBuild: [],
        outcome: 'unchanged',
      });
    }
    expect(
      yield* publishOver([releaseAt(FIRST, 1)], [invoices('routine')], {
        retired: [
          {
            key: CapabilityKeySchema.make(AGENTS),
            moduleKey: ModuleKeySchema.make('shell-super-app'),
            reason: 'Removed',
            retiredIn: 'v2',
          },
        ],
        superseded: 'keep',
      }),
    ).toMatchObject({ missingFromBuild: [], outcome: 'published' });
  }),
);

it.effect('guards declarations superseded by releases stored before the facts', () =>
  Effect.gen(function* supersededWithoutFacts() {
    for (const check of [true, false]) {
      const releases = history();
      expect(yield* Effect.flip(publishOver(releases, FIRST, { check }))).toMatchObject({
        code: 'access_catalog_release_superseded',
      });
      expect(yield* publishOver(releases, FIRST, { check, superseded: 'keep' })).toMatchObject({
        outcome: 'kept_current',
      });
      expect(releases).toEqual(history());
    }
    // A deliberate return still rolls forward.
    const releases = history();
    expect((yield* publishOver(releases, FIRST, { superseded: 'publish' })).outcome).toBe('published');
    expect(releases.at(-1)?.digest).toBe(releaseAt(FIRST, 3).digest);
  }),
);

it.effect('publishes one plain successor that records the facts of the current declarations', () =>
  Effect.gen(function* factRecordingSuccessor() {
    for (const superseded of ['refuse', 'keep'] as const) {
      const releases = history();
      expect((yield* publishOver(releases, SECOND, { check: true, superseded })).outcome).toBe('publication_required');
      expect((yield* publishOver(releases, SECOND, { superseded })).outcome).toBe('published');
      expect(releases.slice(0, 2)).toEqual(history());
      expect(releases[2]?.digest).toBe(releaseAt(SECOND, 3).digest);
      expect((yield* publishOver(releases, SECOND, { superseded })).outcome).toBe('unchanged');
      // Once the facts are recorded, the older declarations are still the superseded ones.
      expect((yield* publishOver(releases, FIRST, { check: true, superseded: 'keep' })).outcome).toBe('kept_current');
    }
  }),
);

it.effect('gives the fact-recording successor its own identity when its content was released before', () =>
  Effect.gen(function* factsAfterRepublication() {
    const releases = [releaseAt(SECOND, 1), storedWithoutFacts(SECOND, 2)];
    expect((yield* publishOver(releases, SECOND)).outcome).toBe('published');
    expect(releases[2]?.id).not.toBe(releases[0]?.id);
    expect(releases[2]?.digest).toBe(catalogReleaseDigest(releaseAt(SECOND, 3).entries, releases[1]?.digest));
  }),
);

/* Page admission is structural, so no tenant is offered an item for a page of the Shell: the operator sees it. */
const WITHDRAWN = [invoices('routine'), shell()];

it.effect('names the administration pages whose admission the build changes, checking and publishing', () =>
  Effect.gen(function* admissionChanges() {
    const closed = [{ admits: false, key: AGENTS }];
    for (const check of [true, false]) {
      const releases = [releaseAt(FIRST, 1)];
      expect((yield* publishOver(releases, WITHDRAWN, { check })).adminAdmissionChanges).toEqual(closed);
    }
    const opened = yield* publishOver([releaseAt(WITHDRAWN, 1)], FIRST, { check: true });
    expect(opened.adminAdmissionChanges).toEqual([{ admits: true, key: AGENTS }]);
    // A kept release still names it: the running build admits by its own declaration.
    const kept = yield* publishOver([releaseAt(WITHDRAWN, 1), releaseAt(FIRST, 2)], WITHDRAWN, {
      check: true,
      superseded: 'keep',
    });
    expect({ changes: kept.adminAdmissionChanges, outcome: kept.outcome }).toEqual({
      changes: closed,
      outcome: 'kept_current',
    });
  }),
);

it.effect('names no admission change against a release that did not record it, or for an equal one', () =>
  Effect.gen(function* noAdmissionChange() {
    const unrecorded = yield* publishOver([storedWithoutFacts(FIRST, 1)], WITHDRAWN);
    expect(unrecorded.adminAdmissionChanges).toEqual([]);
    expect((yield* publishOver([releaseAt(FIRST, 1)], FIRST)).adminAdmissionChanges).toEqual([]);
  }),
);

const upgraded = () => [storedWithoutFacts(FIRST, 1), releaseAt(FIRST, 2)];

it.effect('publishes an admission withdrawn since a release that recorded it, whatever older releases omit', () =>
  Effect.gen(function* admissionAfterUpgrade() {
    for (const superseded of ['refuse', 'keep'] as const) {
      const releases = upgraded();
      expect((yield* publishOver(releases, WITHDRAWN, { check: true, superseded })).outcome).toBe(
        'publication_required',
      );
      expect((yield* publishOver(releases, WITHDRAWN, { superseded })).outcome).toBe('published');
    }
    // With a removal held back, the admission no release published is reported as unpublished, not as held.
    const kept = yield* publishOver(upgraded(), [shell()], { check: true, superseded: 'keep' });
    expect({ heldAtCurrent: kept.heldAtCurrent, unpublished: kept.unpublished }).toEqual({
      heldAtCurrent: [],
      unpublished: [AGENTS],
    });
  }),
);

/* The demo trunk's release activation recorded Novinky items under ids of its own (`ontos.access.release-item`). */
const TENANT = '11111111-1111-4111-8111-111111111111';
const ROLE = '22222222-2222-4222-8222-222222222222';
const OWNER = '33333333-3333-4333-8333-333333333333';

const tenantOn = (pinned: CatalogSnapshot, items: readonly AccessChangeItem[]) =>
  Effect.gen(function* tenantOnRelease() {
    const revision = yield* Schema.decodeUnknownEffect(RoleRevisionSchema)({
      catalogSnapshotId: pinned.id,
      cells: [],
      createdAt: pinned.publishedAt,
      createdBy: OWNER,
      id: '44444444-4444-4444-8444-444444444444',
      provenance: 'manual',
      revision: 1,
      roleId: ROLE,
      tenantId: TENANT,
    });
    return {
      installedModuleKeys: new Set(['billing.invoices', 'shell-super-app']),
      items,
      revisions: [revision],
      roles: [],
    };
  });

it.effect('owes nothing for a change the tenant already holds under the release activation id', () =>
  Effect.gen(function* heldUnderActivationIds() {
    const first = releaseAt(FIRST, 1);
    const releases = [first, releaseAt(SECOND, 2)];
    const planned = yield* owedItemsOf(TENANT, yield* tenantOn(first, []), releases);
    expect(planned.length).toBeGreaterThan(0);
    // The same changes as the activation recorded them: same release, kind and key, another id.
    const recorded = planned.map((item) => ({
      ...item,
      id: AccessChangeItemIdSchema.make(
        stableUuid(
          [
            'ontos.access.release-item',
            TENANT,
            item.catalogSnapshotId,
            changeItemIdentityKey(item.kind, item.capabilityKey),
          ].join(':'),
        ),
      ),
    }));
    expect(recorded.map(({ id }) => id)).not.toEqual(planned.map(({ id }) => id));
    const tenant = yield* tenantOn(first, recorded);
    expect(yield* owedItemsOf(TENANT, tenant, releases)).toEqual([]);
    // The handoff counts them complete, so the publication reports the tenant complete.
    expect(yield* requireCompleteHandoff(tenant, TENANT, tenant.installedModuleKeys, releases)).toEqual(releases);
  }),
);
