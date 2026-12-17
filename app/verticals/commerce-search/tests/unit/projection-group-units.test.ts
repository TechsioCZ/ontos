import { PublicCategoryChangesRowSchema } from '@app/catalog-selection-contracts/public-category-documents';
import {
  CoreSearchProjectionInvalid,
  CoreSearchProjectionStore,
  CoreSearchProjectionUnavailable,
  ScopedRoutineInvocationError,
  makeInMemoryCoreSearchProjectionStore,
  resolveCoreSearchStructuredProfile,
  TrustedPrincipalContextSchema,
} from '@app/core-runtime';
import type { OperationalScope, ScopedRoutineInvoker } from '@app/core-runtime';
import { CORE_SEARCH_TIER_MECHANISMS } from '@app/core-runtime/search/structured/contracts';
import type { CoreSearchStructuredPageRequestInput } from '@app/core-runtime/search/structured/contracts';
import { makeInMemoryCoreSearchCatchUp } from '@app/core-runtime/testing/search-catch-up-in-memory';
import { attestOutboxWorkerHandlerContext } from '@app/core-runtime/testing/outbox';
import { Duration, Effect, Layer, Option, Result, Schema } from 'effect';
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
import { desiredGroupUnits, groupRegistration, GroupUnitRowSchema } from '../../src/projection/groups/units.ts';
import { decodeLaneWork } from '../../src/projection/lane-build/descriptor.ts';
import type { RunnerStore } from '../../src/projection/runner/run.ts';
import type { GroupOwnerReads, GroupUnitRow, GroupUnitState } from '../../src/projection/groups/units.ts';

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
const categoryIdOf = (index: number) => `20000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
const edgesAt = '2026-12-17T10:00:00.000000Z';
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

interface OwnerCategory {
  readonly label: string;
  readonly labelRevision: number;
}

/** Catalog as the runner reads it: public Categories by id, and the change answers the test scripts in order. */
const catalogOf = (inventory: Map<string, OwnerCategory>, answers: unknown[]) => {
  const reads: string[] = [];
  const rowsOf = (ids: readonly string[]) =>
    ids.flatMap((categoryId) => {
      const category = inventory.get(categoryId);
      return category === undefined ? [] : [{ categoryId, ...category }];
    });
  const owners: GroupOwnerReads = {
    categoryChanges: (afterEpoch, _edgesAfter, limit) =>
      Effect.sync(() => {
        reads.push(`changes:${afterEpoch}:${String(limit)}`);
        return Schema.decodeUnknownSync(PublicCategoryChangesRowSchema)(answers.shift());
      }),
    categoryDocuments: (_locale, page, limit) =>
      Effect.sync(() => {
        reads.push(Option.isSome(page.ids) ? `keyed:${String(page.ids.value.length)}` : `page:${String(limit)}`);
        if (Option.isSome(page.ids)) {
          return rowsOf(page.ids.value);
        }
        const after = Option.getOrElse(page.after, () => '');
        return rowsOf(
          [...inventory.keys()]
            .toSorted()
            .filter((key) => key > after)
            .slice(0, limit),
        );
      }),
    contentChanges: () => Effect.die('No Content read is expected'),
    contentDocuments: () => Effect.die('No Content read is expected'),
  };
  return { owners, reads };
};

const changesAnswer = (fields: Partial<typeof PublicCategoryChangesRowSchema.Encoded> = {}) => ({
  categoryIds: [],
  edgesAt,
  incarnation: '60000000-0000-4000-8000-000000000001',
  more: false,
  nextEdge: null,
  restart: false,
  sourceEpoch: '7',
  watermark: '0',
  ...fields,
});

/** The seller's unit rows as the runner routines keep them, and every write in order. */
const sellerOf = (initial: GroupUnitRow) => {
  let row = initial;
  const writes: string[] = [];
  const state: GroupUnitState = {
    attachUnits: () =>
      Effect.sync(() => {
        writes.push('attach');
        return [];
      }),
    readUnits: () => Effect.sync(() => [row]),
    rebuildUnits: () =>
      Effect.sync(() => {
        writes.push('rebuild-all');
        row = { ...row, build: Option.some({}) };
        return [row.unitId];
      }),
    recordBuild: (_unitId, build) =>
      Effect.sync(() => {
        writes.push(Option.isSome(build) && build.value.begun !== undefined ? 'checkpoint' : 'rebuild');
        row = { ...row, build };
      }),
    recordCatchUp: (_unitId, coverage, skipped) =>
      Effect.sync(() => {
        writes.push(`catch-up:${coverage.coveredPosition}`);
        row = {
          ...row,
          coreActiveRevision: Option.some(coverage.coreActiveRevision),
          coreInvalidationRevision: Option.some(coverage.coreInvalidationRevision),
          coveredAtMs: Option.some(String(coverage.coveredAtMs)),
          coveredPosition: Option.some(coverage.coveredPosition),
          nextEdgeMs: coverage.nextEdgeMs.pipe(Option.map(String)),
          skippedCount: row.skippedCount + skipped,
        };
      }),
    requestUnit: () => Effect.succeed(false),
    retireUnits: () =>
      Effect.sync(() => {
        writes.push('retire');
        return [];
      }),
    serveUnit: (_unitId, coverage, incarnation, skipped) =>
      Effect.sync(() => {
        writes.push(`serve:${coverage.coveredPosition}`);
        row = {
          ...row,
          build: Option.none(),
          coreActiveRevision: Option.some(coverage.coreActiveRevision),
          coreInvalidationRevision: Option.some(coverage.coreInvalidationRevision),
          coveredAtMs: Option.some(String(coverage.coveredAtMs)),
          coveredPosition: Option.some(coverage.coveredPosition),
          incarnation,
          nextEdgeMs: coverage.nextEdgeMs.pipe(Option.map(String)),
          skippedCount: skipped,
          state: 'SERVING',
        };
      }),
  };
  return { current: () => row, state, writes };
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

const inventoryOf = (count: number) =>
  new Map(
    Array.from({ length: count }, (_, index) => [
      categoryIdOf(index + 1),
      { label: `Kategorie ${String(index + 1)}`, labelRevision: 1 },
    ]),
  );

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

        expect(yield* buildGroupUnits(ports, { deadlineMs: Number.MAX_SAFE_INTEGER, desired: [] })).toEqual({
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
      expect(yield* buildGroupUnits(ports, { deadlineMs: 0, desired: [] })).toEqual({ pending: true });
      expect(catalog.reads).toEqual([]);
      expect(yield* buildGroupUnits(ports, { deadlineMs: Number.MAX_SAFE_INTEGER, desired: [] })).toEqual({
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
        yield* buildGroupUnits(ports, { deadlineMs: Number.MAX_SAFE_INTEGER, desired: [] });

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
});

/** A failing owner or Core call, as the runner reads it. */
const outage = new CoreSearchProjectionUnavailable({
  code: 'core_search_projection_unavailable',
  reason: 'test outage',
});

describe('group units never hold the Product work of a turn', () => {
  it.effect('a failed or refused group build settles: nothing pending, the checkpoint kept or restarted', () =>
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
      expect(yield* buildGroupUnits(ports, { deadlineMs: Number.MAX_SAFE_INTEGER, desired: [] })).toEqual({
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
      expect(yield* buildGroupUnits(refusing, { deadlineMs: Number.MAX_SAFE_INTEGER, desired: [] })).toEqual({
        pending: false,
      });
      expect(seller.writes).toContain('rebuild');
    }),
  );

  it.effect(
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
      }).pipe(
        Effect.provide(Layer.mergeAll(RunStateLive, commerceSearchCapabilitiesLayer(commerceSearchCapabilityStates))),
      ),
  );
});

describe('group units of an owner the host does not install', () => {
  it.effect(
    'asks for no unit of a group whose owner capability is not installed: a settled state, not a pending one',
    () =>
      Effect.gen(function* absentOwner() {
        const work = yield* decodeLaneWork({
          activeGeneration: 0,
          configuration: null,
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
            },
          ],
        });
        const groupsWith = (states: typeof commerceSearchCapabilityStates) =>
          CommerceSearchCapabilities.pipe(
            Effect.flatMap((capabilities) => desiredGroupUnits(capabilities, { tenantId, work })),
            Effect.map((units) => units.map(({ group }) => group)),
            Effect.provide(commerceSearchCapabilitiesLayer(states)),
          );
        expect(yield* groupsWith(commerceSearchCapabilityStates)).toEqual(['CATEGORIES', 'CONTENT']);
        expect(
          yield* groupsWith({ ...commerceSearchCapabilityStates, 'content.publication': { kind: 'not_installed' } }),
        ).toEqual(['CATEGORIES']);
      }),
  );
});
