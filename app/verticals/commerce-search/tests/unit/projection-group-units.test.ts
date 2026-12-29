import {
  CoreSearchProjectionInvalid,
  CoreSearchProjectionStore,
  CoreSearchProjectionUnavailable,
  ScopedRoutineInvocationError,
  makeInMemoryCoreSearchProjectionStore,
  resolveCoreSearchStructuredProfile,
  TrustedPrincipalContextSchema,
} from '@app/core-runtime';
import type { CoreSearchGenerationState, OperationalScope, ScopedRoutineInvoker } from '@app/core-runtime';
import { CORE_SEARCH_TIER_MECHANISMS } from '@app/core-runtime/search/structured/contracts';
import type { CoreSearchStructuredPageRequestInput } from '@app/core-runtime/search/structured/contracts';
import { makeInMemoryCoreSearchCatchUp } from '@app/core-runtime/testing/search-catch-up-in-memory';
import { attestOutboxWorkerHandlerContext } from '@app/core-runtime/testing/outbox';
import { Context, Duration, Effect, Layer, Option, Result, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'effect-rstest';

import { discoveryDefaultsV1 } from '../../src/configuration/policy/defaults.ts';
import { discoveryStructuredProfile } from '../../src/configuration/policy/profile.ts';
import { SearchOptionsSchema } from '../../src/configuration/policy/schema.ts';
import { buildGroupUnits, GROUP_STAGE_ROWS } from '../../src/projection/groups/build.ts';
import type { GroupBuildPorts } from '../../src/projection/groups/build.ts';
import { catchUpGroupUnits, GROUP_CATCH_UP_BOUND, groupUnitWithinBound } from '../../src/projection/groups/catch-up.ts';
import type { GroupCatchUpPorts } from '../../src/projection/groups/catch-up.ts';
import { groupBuildStep, groupCatchUpStep, groupRecoverStep } from '../../src/projection/groups/runner.ts';
import { RunStateLive } from '../../src/projection/run/run-state.ts';
import { RunStateService } from '../../src/projection/run/run-state-service.ts';
import {
  CommerceSearchCapabilities,
  commerceSearchCapabilitiesLayer,
  commerceSearchCapabilityStates,
} from '../../src/capabilities/registry.ts';
import {
  desiredGroupUnits,
  GroupUnitIdSchema,
  groupRegistration,
  GroupUnitRowSchema,
} from '../../src/projection/groups/units.ts';
import { decodeLaneWork } from '../../src/projection/lane-build/descriptor.ts';
import type { RunnerStore } from '../../src/projection/runner/run.ts';
import type { GroupOwnerReads, GroupUnitRow, GroupUnitState } from '../../src/projection/groups/units.ts';
import { PublicCategoryChangesRowSchema } from '@app/catalog-selection-contracts/public-category-documents';
import { PublishedStorefrontChangesRowSchema } from '@app/content-contracts/published-search-documents';
import { pageChoiceOf, TEST_STOREFRONT_REGISTRATION } from '../support/group-page-fakes.ts';
import { catalogOf, categoryIdOf, changesAnswer, inventoryOf, sellerOf } from '../support/group-unit-fakes.ts';

/*
 * A Category group unit built from empty and kept current over the in-memory Core stores (D26 design sections 4 and
 * 10, steps 6 and 7): the owner position is read first, the inventory is staged at most 1,000 documents per Core page
 * with a checkpoint after each, a row that does not decode is skipped alone, and the unit serves from the start
 * position. Catch-up then applies keyed changes as one covered change, advances the covered position also when
 * nothing changed, and rebuilds when the owner cannot follow its history.
 */

const tenantId = '10000000-0000-4000-8000-000000000001';
const unitId = '40000000-0000-4000-8000-000000000001';
const storefrontAppId = 'store-one';
const nextEdge = '2099-01-01T00:00:00.000000Z';

const worker = attestOutboxWorkerHandlerContext({
  attemptNumber: 1,
  claimId: 'claim',
  compositionRevision: '0'.repeat(64),
  consumerModuleKey: 'commerce.search',
  deliveryId: 'delivery',
  domainEventId: 'event',
  legalEntityScope: 'required',
  messageId: 'message',
  producerModuleKey: 'commerce.search',
  tenantId,
  tenantSequenceNo: 1n,
  topic: 'commerce.search.projection-work-requested.v1',
  workerKey: 'commerce.search.run-search-projection-work',
});
const scope: OperationalScope = {
  ...Schema.decodeSync(TrustedPrincipalContextSchema)({
    authBindingId: '40000000-0000-4000-8000-000000000009',
    authContextRef: 'better-auth-session:group-units-test',
    authMethod: 'session',
    principalId: '40000000-0000-4000-8000-000000000008',
    tenantId,
  }),
  correlationId: 'group-units-test',
};

const fixture = Effect.gen(function* groupUnitFixture() {
  const options = yield* Schema.decodeUnknownEffect(SearchOptionsSchema)(discoveryDefaultsV1.options);
  const profile = yield* discoveryStructuredProfile({
    analyzer: { kind: 'none' },
    group: 'CATEGORIES',
    language: 'cs',
    metrics: [],
    options,
  });
  const row = yield* Schema.decodeUnknownEffect(GroupUnitRowSchema)({
    analyzerIdentity: 'none',
    build: {},
    channel: null,
    coreActiveRevision: null,
    coreInvalidationRevision: null,
    coveredAtMs: null,
    coveredPosition: null,
    groupKind: 'CATEGORIES',
    incarnation: null,
    languageTag: 'cs',
    nextEdgeMs: null,
    profile,
    profileFingerprint: 'profile',
    skippedCount: 0,
    state: 'REQUESTED',
    storefrontAppId,
    storefrontApplicationId: null,
    unitId,
  });
  const { registration, unit } = yield* groupRegistration(row, tenantId);
  const binding = yield* Effect.fromNullishOr(
    Result.getOrUndefined(resolveCoreSearchStructuredProfile(registration, unit)),
  );
  const core = yield* makeInMemoryCoreSearchCatchUp([registration]).pipe(
    Effect.provideService(CoreSearchProjectionStore, makeInMemoryCoreSearchProjectionStore([registration])),
  );
  return { binding, core, row, unit };
});

const titleSearch = (
  unit: Effect.Success<typeof fixture>['unit'],
  binding: Effect.Success<typeof fixture>['binding'],
  query: string,
): CoreSearchStructuredPageRequestInput => ({
  binding: 'configuration-1',
  counts: [],
  filters: [],
  include: { matchedMembers: 0, total: true },
  lexical: {
    query,
    request: {
      policy: { morphology: { kind: 'disabled' }, prefix: false, synonyms: false, typo: { kind: 'disabled' } },
      rules: [],
      scope: {
        actualLanguage: 'cs',
        consumer: 'commerce-search',
        storefrontId: storefrontAppId,
        tenantId,
      },
      slots: [{ alternatives: [{ kind: 'token', text: query }], id: 'slot-0' }],
    },
  },
  order: {
    adjustments: [],
    classWeights: { A: 1000, B: 300, C: 100, D: 10 },
    kind: 'relevance',
    priorities: CORE_SEARCH_TIER_MECHANISMS,
  },
  pageSize: 5,
  profileFingerprint: binding.fingerprint,
  unit,
});

describe('Category group unit', () => {
  it.effect(
    'builds from empty in bounded, checkpointed pages, skipping a bad row alone, and serves the start position',
    () =>
      Effect.gen(function* buildFromEmpty() {
        const { binding, core, row, unit } = yield* fixture;
        const inventory = inventoryOf(1200);
        // A row Catalog hands over that does not decode: skipped with its key, the traversal continues after it.
        inventory.set(categoryIdOf(600), { label: 'Bez revize', labelRevision: 0 });
        const catalog = catalogOf(inventory, [changesAnswer({ nextEdge })]);
        const seller = sellerOf(row);
        const ports: GroupBuildPorts = {
          context: worker,
          leased: (work) => work({ owners: catalog.owners, state: seller.state }),
          newId: Effect.succeed('50000000-0000-4000-8000-000000000001'),
          storeFor: () => Effect.succeed({ binding, projection: core.projectionStore, unit }),
        };

        expect(
          yield* buildGroupUnits(ports, { deadlineMs: Number.MAX_SAFE_INTEGER, desired: [], generation: 0 }),
        ).toEqual({
          pending: false,
        });
        // The position first, then Catalog pages of 500 staged 1,000 rows at a time: 3 reads, 2 Core pages, 1 activation.
        expect(catalog.reads).toEqual(['changes:0:0', 'page:500', 'page:500', 'page:500']);
        expect(GROUP_STAGE_ROWS).toBe(1000);
        // Then the serving slices are pointed at what serves, and what nothing asks for retires.
        expect(seller.writes).toEqual(['checkpoint', 'checkpoint', 'checkpoint', 'serve:7', 'attach', 'retire']);
        const served = seller.current();
        expect(served).toMatchObject({ coveredPosition: Option.some('7'), skippedCount: 1, state: 'SERVING' });
        expect(served.nextEdgeMs).toEqual(Option.some(String(Date.parse('2099-01-01T00:00:00.000Z'))));
        const page = yield* core.structuredStore.queryPage(titleSearch(unit, binding, 'kategorie'), scope);
        expect(page.total).toBe(1199);
        const skipped = yield* core.structuredStore.queryPage(titleSearch(unit, binding, 'revize'), scope);
        expect(skipped.total).toBe(0);
      }),
  );

  it.effect('catches a Category inserted behind the read cursor between inventory pages', () =>
    Effect.gen(function* insertedBehindCursor() {
      const { binding, core, row, unit } = yield* fixture;
      const inventory = inventoryOf(600);
      const answers: unknown[] = [changesAnswer()];
      const catalog = catalogOf(inventory, answers);
      const insertedId = categoryIdOf(0);
      let duringPage = true;
      const owners: GroupOwnerReads = {
        ...catalog.owners,
        categoryDocuments: (_locale, page, limit) =>
          catalog.owners.categoryDocuments(_locale, page, limit).pipe(
            Effect.map((rows) => {
              if (duringPage && Option.isNone(page.ids) && Option.isSome(page.after)) {
                duringPage = false;
                // Sorts before the read cursor, so the pages already answered cannot carry it.
                inventory.set(insertedId, { label: 'Vložená kategorie', labelRevision: 1 });
                answers.push(changesAnswer({ categoryIds: [insertedId], sourceEpoch: '8', watermark: '8' }));
              }
              return rows;
            }),
          ),
      };
      const seller = sellerOf(row);
      const ports: GroupBuildPorts & GroupCatchUpPorts = {
        context: worker,
        leased: (work) => work({ owners, state: seller.state }),
        newId: Effect.succeed('50000000-0000-4000-8000-000000000005'),
        storeFor: () => Effect.succeed({ binding, catchUp: core.catchUpStore, projection: core.projectionStore, unit }),
      };
      expect(
        yield* buildGroupUnits(ports, { deadlineMs: Number.MAX_SAFE_INTEGER, desired: [], generation: 0 }),
      ).toEqual({
        pending: false,
      });
      expect(catalog.reads).toEqual(['changes:0:0', 'page:500', 'page:500']);
      expect(seller.current().coveredPosition).toEqual(Option.some('7'));
      expect((yield* core.structuredStore.queryPage(titleSearch(unit, binding, 'kategorie'), scope)).total).toBe(600);
      expect((yield* core.structuredStore.queryPage(titleSearch(unit, binding, 'vlozena'), scope)).total).toBe(0);

      // Catch-up from the epoch read before the traversal applies the inserted Category.
      yield* catchUpGroupUnits(ports, { deadlineMs: Number.MAX_SAFE_INTEGER });
      expect(catalog.reads.slice(-2)).toEqual(['changes:7:1000', 'keyed:1']);
      expect(seller.current().coveredPosition).toEqual(Option.some('8'));
      expect((yield* core.structuredStore.queryPage(titleSearch(unit, binding, 'kategorie'), scope)).total).toBe(601);
      expect((yield* core.structuredStore.queryPage(titleSearch(unit, binding, 'vlozena'), scope)).total).toBe(1);
    }),
  );

  /*
   * C12 review points 3 and 6: an owner with nothing to publish for the group still gives the storefront a unit that
   * serves, empty, so it never holds a lane's promotion back. That is also the Tenant whose Content module is not
   * active: Content's runner reads answer its Tenant under Content's tenant RLS only, with no module check, so they
   * answer empty there rather than refusing.
   */
  it.effect('an owner with no public Category or published Content gives an empty unit that serves', () =>
    Effect.gen(function* emptyUnits() {
      const options = yield* Schema.decodeUnknownEffect(SearchOptionsSchema)(discoveryDefaultsV1.options);
      const emptyOwners: GroupOwnerReads = {
        categoryChanges: () =>
          Effect.succeed(Schema.decodeUnknownSync(PublicCategoryChangesRowSchema)(changesAnswer({ sourceEpoch: '3' }))),
        categoryDocuments: () => Effect.succeed([]),
        contentChanges: () =>
          Effect.succeed(
            Schema.decodeUnknownSync(PublishedStorefrontChangesRowSchema)({
              more: false,
              position: '3',
              restart: false,
              uses: [],
              watermark: '3',
            }),
          ),
        contentDocuments: () => Effect.succeed([]),
      };
      for (const group of ['CATEGORIES', 'CONTENT'] as const) {
        const profile = yield* discoveryStructuredProfile({
          analyzer: { kind: 'none' },
          group,
          language: 'cs',
          metrics: [],
          options,
        });
        const content = group === 'CONTENT';
        const row = yield* Schema.decodeUnknownEffect(GroupUnitRowSchema)({
          analyzerIdentity: 'none',
          build: {},
          channel: content ? 'B2C' : null,
          coreActiveRevision: null,
          coreInvalidationRevision: null,
          coveredAtMs: null,
          coveredPosition: null,
          groupKind: group,
          incarnation: null,
          languageTag: 'cs',
          nextEdgeMs: null,
          profile,
          profileFingerprint: 'profile',
          skippedCount: 0,
          state: 'REQUESTED',
          storefrontAppId,
          storefrontApplicationId: content ? TEST_STOREFRONT_REGISTRATION : null,
          unitId,
        });
        const { registration, unit } = yield* groupRegistration(row, tenantId);
        const binding = yield* Effect.fromNullishOr(
          Result.getOrUndefined(resolveCoreSearchStructuredProfile(registration, unit)),
        );
        const projection = makeInMemoryCoreSearchProjectionStore([registration]);
        const seller = sellerOf(row);
        const ports: GroupBuildPorts = {
          context: worker,
          leased: (work) => work({ owners: emptyOwners, state: seller.state }),
          newId: Effect.succeed('50000000-0000-4000-8000-000000000003'),
          storeFor: () => Effect.succeed({ binding, projection, unit }),
        };
        expect(
          yield* buildGroupUnits(ports, { deadlineMs: Number.MAX_SAFE_INTEGER, desired: [], generation: 0 }),
        ).toEqual({ pending: false });
        expect(seller.writes, group).toEqual(['checkpoint', 'checkpoint', 'serve:3', 'attach', 'retire']);
        expect(seller.current(), group).toMatchObject({ coveredPosition: Option.some('3'), state: 'SERVING' });
        expect((yield* projection.readGenerationForWorker(unit, worker)).activeRevision, group).not.toBe('0');
      }
    }),
  );

  it.effect('stops at the deadline with the checkpoint kept, and continues from it at the next turn', () =>
    Effect.gen(function* deadline() {
      const { binding, core, row, unit } = yield* fixture;
      const catalog = catalogOf(inventoryOf(3), [changesAnswer()]);
      const seller = sellerOf(row);
      const ports: GroupBuildPorts = {
        context: worker,
        leased: (work) => work({ owners: catalog.owners, state: seller.state }),
        newId: Effect.succeed('50000000-0000-4000-8000-000000000002'),
        storeFor: () => Effect.succeed({ binding, projection: core.projectionStore, unit }),
      };
      expect(yield* buildGroupUnits(ports, { deadlineMs: 0, desired: [], generation: 0 })).toEqual({ pending: true });
      expect(catalog.reads).toEqual([]);
      expect(
        yield* buildGroupUnits(ports, { deadlineMs: Number.MAX_SAFE_INTEGER, desired: [], generation: 0 }),
      ).toEqual({
        pending: false,
      });
      expect(seller.current().state).toBe('SERVING');
    }),
  );

  it.effect(
    'catches up keyed changes as one covered change, advances when nothing changed, and rebuilds on restart',
    () =>
      Effect.gen(function* catchUp() {
        const { binding, core, row, unit } = yield* fixture;
        const inventory = inventoryOf(3);
        const [first = '', second = ''] = [...inventory.keys()];
        const answers: unknown[] = [changesAnswer()];
        const catalog = catalogOf(inventory, answers);
        const seller = sellerOf(row);
        const ports: GroupBuildPorts & GroupCatchUpPorts = {
          context: worker,
          leased: (work) => work({ owners: catalog.owners, state: seller.state }),
          newId: Effect.succeed('50000000-0000-4000-8000-000000000003'),
          storeFor: () =>
            Effect.succeed({ binding, catchUp: core.catchUpStore, projection: core.projectionStore, unit }),
        };
        yield* buildGroupUnits(ports, { deadlineMs: Number.MAX_SAFE_INTEGER, desired: [], generation: 0 });

        // A relabelled and a hidden Category: one keyed read, one covered change, the edge for the runner's wake.
        inventory.set(first, { label: 'Kancelářské židle', labelRevision: 2 });
        inventory.delete(second);
        answers.push(changesAnswer({ categoryIds: [first, second], nextEdge, sourceEpoch: '9', watermark: '9' }));
        const turn = yield* catchUpGroupUnits(ports, { deadlineMs: Number.MAX_SAFE_INTEGER });
        expect(turn).toEqual({ pending: false, wakeAtMs: Date.parse('2099-01-01T00:00:00.000Z') });
        expect(catalog.reads.slice(-2)).toEqual(['changes:7:1000', 'keyed:2']);
        expect(seller.current().coveredPosition).toEqual(Option.some('9'));
        expect((yield* core.structuredStore.queryPage(titleSearch(unit, binding, 'zidle'), scope)).total).toBe(1);
        expect((yield* core.structuredStore.queryPage(titleSearch(unit, binding, 'kategorie'), scope)).total).toBe(1);

        // Nothing changed: no keyed read, no Core change, and the unit still covers the newer instant.
        answers.push(changesAnswer({ edgesAt: '2026-12-17T10:05:00.000000Z', sourceEpoch: '9', watermark: '9' }));
        yield* catchUpGroupUnits(ports, { deadlineMs: Number.MAX_SAFE_INTEGER });
        expect(catalog.reads.at(-1)).toBe('changes:9:1000');
        expect(seller.current().coveredAtMs).toEqual(Option.some(String(Date.parse('2026-12-17T10:05:00.000Z'))));

        // A history Catalog cannot follow: the unit is rebuilt and keeps serving meanwhile.
        answers.push(changesAnswer({ restart: true, sourceEpoch: '9', watermark: '9' }));
        yield* catchUpGroupUnits(ports, { deadlineMs: Number.MAX_SAFE_INTEGER });
        expect(seller.writes.at(-1)).toBe('rebuild');
        expect(seller.current()).toMatchObject({ build: Option.some({}), state: 'SERVING' });
      }),
  );

  // Core accepts a covered change only above the unit's rebuild version. The unit's own version line keeps an
  // effective edge with no new Catalog epoch, a second one at the same epoch and the first change after a RECOVER
  // rebuild keyed changes; a withdrawal is a keyed delete. None of them rebuilds the unit.
  it.effect('applies edge-only changes, a change right after a RECOVER rebuild and a withdrawal as keyed changes', () =>
    Effect.gen(function* keyedOnly() {
      const { binding, core, row, unit } = yield* fixture;
      const inventory = inventoryOf(3);
      const [first = '', second = '', third = ''] = [...inventory.keys()];
      const answers: unknown[] = [changesAnswer()];
      const catalog = catalogOf(inventory, answers);
      const seller = sellerOf(row);
      let generations = 0;
      const ports: GroupBuildPorts & GroupCatchUpPorts = {
        context: worker,
        leased: (work) => work({ owners: catalog.owners, state: seller.state }),
        // Every rebuild begins a new generation.
        newId: Effect.sync(() => {
          generations += 1;
          return `50000000-0000-4000-8000-${String(generations).padStart(12, '0')}`;
        }),
        storeFor: () => Effect.succeed({ binding, catchUp: core.catchUpStore, projection: core.projectionStore, unit }),
      };
      const total = (query: string) =>
        core.structuredStore.queryPage(titleSearch(unit, binding, query), scope).pipe(Effect.map((page) => page.total));
      // Each change read answers a later instant: the edges it covers end there.
      let reads = 0;
      const catchUp = (categoryIds: readonly string[], epoch: string) => {
        reads += 1;
        const edgesAt = `2026-12-17T11:${String(reads).padStart(2, '0')}:00.000000Z`;
        answers.push(changesAnswer({ categoryIds: [...categoryIds], edgesAt, sourceEpoch: epoch, watermark: epoch }));
        return catchUpGroupUnits(ports, { deadlineMs: Number.MAX_SAFE_INTEGER });
      };
      yield* buildGroupUnits(ports, { deadlineMs: Number.MAX_SAFE_INTEGER, desired: [], generation: 0 });
      expect(seller.current().coveredPosition).toEqual(Option.some('7'));

      // A grant edge takes effect with no Catalog epoch since the build, then a second one at the same epoch.
      inventory.set(first, { label: 'Židle', labelRevision: 2 });
      yield* catchUp([first], '7');
      inventory.set(second, { label: 'Stoly', labelRevision: 2 });
      yield* catchUp([second], '7');
      expect([yield* total('zidle'), yield* total('stoly'), yield* total('kategorie')]).toEqual([1, 1, 1]);

      // RECOVER rebuilds the unit at the unchanged epoch; the next one-epoch change still applies as a keyed change.
      yield* seller.state.rebuildUnits();
      answers.push(changesAnswer());
      yield* buildGroupUnits(ports, { deadlineMs: Number.MAX_SAFE_INTEGER, desired: [], generation: 0 });
      expect(seller.current()).toMatchObject({ build: Option.none(), state: 'SERVING' });
      inventory.delete(third);
      yield* catchUp([third], '8');
      expect(yield* total('kategorie')).toBe(0);
      expect(seller.current().coveredPosition).toEqual(Option.some('8'));
      expect(seller.writes.filter((write) => write === 'rebuild')).toEqual([]);
    }),
  );
});

describe('group staleness bound', () => {
  it('fails closed once the oldest unapplied change or a reached edge is older than five minutes', () => {
    const bound = Duration.toMillis(GROUP_CATCH_UP_BOUND);
    const now = 1_000_000_000;
    const none = { nextEdgeMs: Option.none<number>() };
    expect(groupUnitWithinBound(none, Option.none(), now)).toBe(true);
    expect(groupUnitWithinBound(none, Option.some(now - bound), now)).toBe(true);
    expect(groupUnitWithinBound(none, Option.some(now - bound - 1), now)).toBe(false);
    // A future edge is nothing yet; a reached one counts from the edge.
    expect(groupUnitWithinBound({ nextEdgeMs: Option.some(now + 1) }, Option.none(), now)).toBe(true);
    expect(groupUnitWithinBound({ nextEdgeMs: Option.some(now - bound - 1) }, Option.none(), now)).toBe(false);
  });
});

/** A RECOVER step's input over a routine invoker that records every routine it runs. */
const recordingInvoker = (routines: string[]): ScopedRoutineInvoker => ({
  invoke: (routine) => {
    routines.push(routine.routineKey);
    return Schema.decodeUnknownEffect(Schema.Array(Schema.toType(routine.resultSchema)))([{ unitId }]).pipe(
      Effect.orDie,
    );
  },
});
const recoverInput = (
  routines: string[],
  routineInvoker: ScopedRoutineInvoker = recordingInvoker(routines),
): Parameters<typeof groupRecoverStep>[0] => {
  const store: RunnerStore = {
    acknowledge: () => Effect.die('No queue is touched'),
    claimLease: () => Effect.die('No queue is touched'),
    readRequests: () => Effect.die('No queue is touched'),
    release: () => Effect.die('No queue is touched'),
    rotateEnrollment: () => Effect.die('No queue is touched'),
  };
  return {
    completeEnrollment: () => Effect.die('No enrollment completes here'),
    completeRebuild: () => Effect.die('No rebuild completes here'),
    deadlineMs: Number.MAX_SAFE_INTEGER,
    requests: [],
    runnerId: 'runner',
    withLease: (work) => work({ legalEntityId: tenantId, routineInvoker, tenantId }, store),
  };
};

describe('group units under RECOVER', () => {
  it.effect('rebuilds every live group unit once the recovery fence committed, and nothing before', () =>
    Effect.gen(function* recover() {
      const routines: string[] = [];
      const fenced = yield* groupRecoverStep(recoverInput(routines), { pending: false, recoveryFenceCommitted: true });
      expect(fenced).toEqual({ pending: false, recoveryFenceCommitted: true });
      expect(routines).toEqual(['projection.rebuild_group_units']);
      const unfenced = yield* groupRecoverStep(recoverInput(routines), { pending: true });
      expect(unfenced).toEqual({ pending: true });
      expect(routines).toHaveLength(1);
    }),
  );

  // Nothing else remembers that a recovery owes the units their rebuild, so the acknowledgement waits for the mark.
  it.effect('keeps the RECOVER pending when the mark fails or the slot ends first, and marks at the next turn', () =>
    Effect.gen(function* heldRecover() {
      const routines: string[] = [];
      const fenced = { pending: false, recoveryFenceCommitted: true } as const;
      const failing: ScopedRoutineInvoker = {
        invoke: (routine) =>
          Effect.sync(() => routines.push(routine.routineKey)).pipe(
            Effect.andThen(
              Effect.fail(
                new ScopedRoutineInvocationError({
                  code: 'scoped_routine_invocation_failed',
                  constraint: Option.none(),
                  ownerModuleKey: routine.ownerModuleKey,
                  postgresCode: Option.none(),
                  reason: 'test outage',
                  routineKey: routine.routineKey,
                }),
              ),
            ),
          ),
      };
      const held = { pending: true, recoveryFenceCommitted: true, wakeAtMs: 1000 };
      expect(yield* groupRecoverStep(recoverInput(routines, failing), fenced)).toEqual(held);
      expect(routines).toEqual(['projection.rebuild_group_units']);
      expect(yield* groupRecoverStep({ ...recoverInput(routines), deadlineMs: 0 }, fenced)).toEqual(held);
      expect(routines).toHaveLength(1);
      expect(yield* groupRecoverStep(recoverInput(routines), fenced)).toEqual(fenced);
      expect(routines).toEqual(['projection.rebuild_group_units', 'projection.rebuild_group_units']);
    }),
  );
});

/** A failing owner or Core call, as the runner reads it. */
const outage = new CoreSearchProjectionUnavailable({
  code: 'core_search_projection_unavailable',
  reason: 'test outage',
});

it.layer(Layer.mergeAll(RunStateLive, commerceSearchCapabilitiesLayer(commerceSearchCapabilityStates)))(
  'group units never hold the Product work of a turn',
  (suite) => {
    suite.effect('a failed or refused group build settles: nothing pending, the checkpoint kept or restarted', () =>
      Effect.gen(function* failedBuilds() {
        const { binding, core, row, unit } = yield* fixture;
        const seller = sellerOf(row);
        const owners: GroupOwnerReads = {
          ...catalogOf(inventoryOf(3), []).owners,
          categoryChanges: () => Effect.fail(outage),
        };
        const ports: GroupBuildPorts = {
          context: worker,
          leased: (work) => work({ owners, state: seller.state }),
          newId: Effect.succeed('50000000-0000-4000-8000-000000000004'),
          storeFor: () => Effect.succeed({ binding, projection: core.projectionStore, unit }),
        };
        // An owner outage: the build stays where it was and waits for the next wake.
        expect(
          yield* buildGroupUnits(ports, { deadlineMs: Number.MAX_SAFE_INTEGER, desired: [], generation: 0 }),
        ).toEqual({
          pending: false,
        });
        expect(seller.current().state).toBe('REQUESTED');
        // Core refuses the generation: the build restarts at a later wake, still nothing pending.
        const refusing: GroupBuildPorts = {
          ...ports,
          leased: (work) => work({ owners: catalogOf(inventoryOf(3), [changesAnswer()]).owners, state: seller.state }),
          storeFor: () =>
            Effect.succeed({
              binding,
              projection: {
                ...core.projectionStore,
                rebuildGeneration: () =>
                  Effect.fail(
                    new CoreSearchProjectionInvalid({ code: 'core_search_projection_invalid', reason: 'test refusal' }),
                  ),
              },
              unit,
            }),
        };
        expect(
          yield* buildGroupUnits(refusing, { deadlineMs: Number.MAX_SAFE_INTEGER, desired: [], generation: 0 }),
        ).toEqual({
          pending: false,
        });
        expect(seller.writes).toContain('rebuild');
      }),
    );

    suite.effect(
      'a slot whose group work fails answers exactly its Product result, so the request completes and idles',
      () =>
        Effect.gen(function* productUnaffected() {
          const routines: string[] = [];
          const failing: ScopedRoutineInvoker = {
            invoke: (routine) =>
              Effect.sync(() => routines.push(routine.routineKey)).pipe(
                Effect.andThen(
                  Effect.fail(
                    new ScopedRoutineInvocationError({
                      code: 'scoped_routine_invocation_failed',
                      constraint: Option.none(),
                      ownerModuleKey: routine.ownerModuleKey,
                      postgresCode: Option.none(),
                      reason: 'test outage',
                      routineKey: routine.routineKey,
                    }),
                  ),
                ),
              ),
          };
          const input = recoverInput([], failing);
          const delivery = {
            capabilities: yield* CommerceSearchCapabilities,
            context: worker,
            runState: yield* RunStateService,
            seller: { legalEntityId: tenantId, tenantId },
            stores: { forRegistration: () => Effect.die('No Core store opens') },
          };
          for (const product of [{ pending: false }, { pending: true }, { pending: false, wakeAtMs: 42 }]) {
            // Catch-up cannot read its units; the build cannot read the lane work: each slot is its Product result.
            expect(yield* groupCatchUpStep(delivery)(input, product)).toEqual(product);
            expect(yield* groupBuildStep(delivery)(input, product)).toEqual(product);
          }
          expect(routines).toEqual(
            Array.from({ length: 3 }, () => ['projection.read_group_units', 'projection.read_lane_work']).flat(),
          );
          // Group work that is due again soon (its budget is spent: the slot ends within the margin) only adds a wake;
          // the slot stays exactly as pending as its Product work.
          for (const step of [groupCatchUpStep(delivery), groupBuildStep(delivery)]) {
            expect(yield* step({ ...input, deadlineMs: 3000 }, { pending: false })).toEqual({
              pending: false,
              wakeAtMs: 1000,
            });
          }
          expect(routines).toHaveLength(6);
        }),
    );
  },
);

describe('group units of an owner the host does not install', () => {
  it.effect(
    'asks for no unit of a group whose owner capability is not installed: a settled state, not a pending one',
    () =>
      Effect.gen(function* absentOwner() {
        const work = yield* decodeLaneWork({
          activeGeneration: 0,
          configuration: null,
          initialDefaultsVersion: 'ontos-commerce-search-defaults-v1',
          slices: [
            {
              channel: 'B2C',
              counterpartyId: null,
              lanes: [],
              languageTag: 'cs',
              marketId: 'cz',
              servingLaneId: null,
              sliceId: '70000000-0000-4000-8000-000000000001',
              state: 'ACTIVE',
              storefrontAppId,
              storefrontApplicationId: TEST_STOREFRONT_REGISTRATION,
            },
          ],
        });
        const groupsWith = (states: typeof commerceSearchCapabilityStates) =>
          Layer.build(commerceSearchCapabilitiesLayer(states)).pipe(
            Effect.flatMap((registry) =>
              desiredGroupUnits(Context.get(registry, CommerceSearchCapabilities), { tenantId, work }),
            ),
            Effect.map((units) => units.map(({ group }) => group)),
          );
        expect(yield* groupsWith(commerceSearchCapabilityStates)).toEqual(['CATEGORIES', 'CONTENT']);
        expect(
          yield* groupsWith({ ...commerceSearchCapabilityStates, 'content.publication': { kind: 'not_installed' } }),
        ).toEqual(['CATEGORIES']);
      }),
  );
});

const unexpected = () => Effect.die('Only catch-up writes here');
const idOf = (suffix: string) => Schema.decodeSync(GroupUnitIdSchema)(`40000000-0000-4000-8000-0000000000${suffix}`);

/** Several serving units of one seller, each kept as the runner routines keep it. */
const servingUnits = (rows: readonly GroupUnitRow[]) => {
  const units = new Map<string, GroupUnitRow>(rows.map((unit) => [unit.unitId, unit]));
  const state: GroupUnitState = {
    attachUnits: unexpected,
    readUnits: () => Effect.sync(() => [...units.values()]),
    rebuildUnits: unexpected,
    recordBuild: unexpected,
    recordCatchUp: (target, coverage) =>
      Effect.sync(() => {
        const unit = units.get(target);
        if (unit !== undefined) {
          units.set(target, {
            ...unit,
            coveredAtMs: Option.some(String(coverage.coveredAtMs)),
            coveredPosition: Option.some(coverage.coveredPosition),
          });
        }
      }),
    requestUnit: unexpected,
    retireUnits: unexpected,
    serveUnit: unexpected,
  };
  return { state, units };
};

const generation: CoreSearchGenerationState = {
  activeGenerationKey: '50000000-0000-4000-8000-000000000099',
  activeRevision: '1',
  coverageVerified: true,
  coveredInvalidationRevision: '1',
  invalidationRevision: '1',
  latestProjectionVersion: '1',
  rebuildVersion: '1',
};

describe('group catch-up within its budget', () => {
  it.effect('applies the units furthest behind first, stops when the budget is spent and resumes there', () =>
    Effect.gen(function* budget() {
      const { binding, row, unit } = yield* fixture;
      const serving = (id: typeof GroupUnitIdSchema.Type, coveredAtMs: number): GroupUnitRow => ({
        ...row,
        build: Option.none(),
        coveredAtMs: Option.some(String(coveredAtMs)),
        coveredPosition: Option.some('5'),
        incarnation: Option.some('60000000-0000-4000-8000-000000000001'),
        state: 'SERVING',
        unitId: id,
      });
      const [late, later, latest] = [idOf('41'), idOf('42'), idOf('43')];
      const seller = servingUnits([serving(latest, 3000), serving(late, 1000), serving(later, 2000)]);
      const applied: string[] = [];
      const ports: GroupCatchUpPorts = {
        context: worker,
        leased: (work) =>
          work({
            owners: {
              ...catalogOf(inventoryOf(1), []).owners,
              categoryChanges: () =>
                Effect.succeed(
                  Schema.decodeUnknownSync(PublicCategoryChangesRowSchema)(
                    changesAnswer({ categoryIds: [categoryIdOf(1)], sourceEpoch: '6', watermark: '6' }),
                  ),
                ),
            },
            state: seller.state,
          }),
        // Every covered change takes ten seconds.
        storeFor: (target) =>
          Effect.succeed({
            binding,
            catchUp: {
              applyCoveredChange: () =>
                TestClock.adjust(Duration.seconds(10)).pipe(
                  Effect.andThen(Effect.sync(() => applied.push(target.unitId))),
                  Effect.as(generation),
                ),
            },
            projection: { readGenerationForWorker: () => Effect.succeed(generation) },
            unit,
          }),
      };
      expect(yield* catchUpGroupUnits(ports, { deadlineMs: 15_000 })).toEqual({ pending: true });
      expect(applied).toEqual([late, later]);
      expect(seller.units.get(latest)?.coveredPosition).toEqual(Option.some('5'));
      // The next turn starts with the unit it did not reach; the others already cover the answer.
      expect(yield* catchUpGroupUnits(ports, { deadlineMs: 35_000 })).toEqual({ pending: false });
      expect(applied).toEqual([late, later, latest]);
      expect([...seller.units.values()].map(({ coveredPosition }) => coveredPosition)).toEqual(
        [1, 2, 3].map(() => Option.some('6')),
      );
    }),
  );

  it.effect('keeps catching up Content while Catalog is unavailable', () =>
    Effect.gen(function* isolation() {
      const { row } = yield* fixture;
      const categories: GroupUnitRow = {
        ...row,
        build: Option.none(),
        coveredPosition: Option.some('5'),
        state: 'SERVING',
      };
      const { storefrontApplicationId } = pageChoiceOf(TEST_STOREFRONT_REGISTRATION);
      const content: GroupUnitRow = {
        ...categories,
        channel: Option.some('B2C'),
        groupKind: 'CONTENT',
        storefrontApplicationId: Option.some(storefrontApplicationId),
        unitId: idOf('51'),
      };
      // A Content unit of an earlier release names no page choice: it reads no storefront's pages and only retires.
      const earlier: GroupUnitRow = { ...categories, groupKind: 'CONTENT', unitId: idOf('52') };
      const seller = servingUnits([categories, content, earlier]);
      const ports: GroupCatchUpPorts = {
        context: worker,
        leased: (work) =>
          work({
            owners: {
              ...catalogOf(inventoryOf(1), []).owners,
              categoryChanges: () => Effect.fail(outage),
              contentChanges: () =>
                Effect.succeed({ more: false, position: '7', restart: false, uses: [], watermark: '7' }),
            },
            state: seller.state,
          }),
        storeFor: () => Effect.die('No covered change is due'),
      };
      expect(yield* catchUpGroupUnits(ports, { deadlineMs: Number.MAX_SAFE_INTEGER })).toEqual({ pending: false });
      expect(seller.units.get(content.unitId)?.coveredPosition).toEqual(Option.some('7'));
      expect(seller.units.get(categories.unitId)?.coveredPosition).toEqual(Option.some('5'));
      expect(seller.units.get(earlier.unitId)?.coveredPosition).toEqual(Option.some('5'));
    }),
  );
});
