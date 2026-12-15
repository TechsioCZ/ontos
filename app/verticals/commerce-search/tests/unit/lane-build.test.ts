import { GuestCoverageSliceSchema } from '@app/assortment-contracts/guest-discovery-coverage';
import { CatalogSearchSourceResponseSchema } from '@app/catalog-selection-contracts/catalog-search-source';
import {
  CoreSearchProjectionUnavailable,
  makeInMemoryCoreSearchProjectionStore,
  scopedRoutineInvokerFromTransaction,
} from '@app/core-runtime';
import type { CoreSearchGenerationState } from '@app/core-runtime';
import type { OutboxWorkerHandlerContext } from '@app/core-runtime/outbox/worker';
import { PgDialect } from 'drizzle-orm/pg-core';
import { Effect, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import {
  PROJECTION_WORK_PARSE_OPTIONS,
  RequestSearchProjectionWorkPayloadSchema,
} from '../../shared/actions/request-search-projection-work.ts';
import {
  CommerceSearchCapabilities,
  commerceSearchCapabilitiesLayer,
  commerceSearchCapabilityStates,
} from '../../src/capabilities/registry.ts';
import { buildRequestedLanes, chooseLane } from '../../src/projection/lane-build/build.ts';
import type { ClaimedLane, LaneBuildPorts, LaneClaim, LaneTarget } from '../../src/projection/lane-build/build.ts';
import { FacetMappingOptionsSchema } from '../../src/facets/evidence.ts';
import { decodeLaneWork } from '../../src/projection/lane-build/descriptor.ts';
import type { LaneDescriptor, LaneWork } from '../../src/projection/lane-build/descriptor.ts';
import { deliveryLaneBuildPorts } from '../../src/projection/lane-build/live.ts';
import { catchUpStep, recoverStep } from '../../src/projection/lane-build/maintenance.ts';
import { runRoutines } from '../../src/projection/run/routines.sql.ts';
import { makeRunState } from '../../src/projection/run/run-state.ts';
import type { RunnerRequest, RunnerStore } from '../../src/projection/runner/run.ts';

const tenantId = 'c3948390-5bbc-464c-9d52-2507709eba16';
const seller = 'dbcf043e-eca2-43fa-9ac7-d2fd07481001';
const plannedSliceId = '00000000-0000-4000-8000-000000000001';
const servingSliceId = '00000000-0000-4000-8000-000000000002';
const servingLaneId = '00000000-0000-4000-8000-0000000000a2';
const requestId = 'c5b94cfd-0313-42cb-8b10-00c50c217d67';
const tuple = { languageTag: 'cs-CZ', marketId: 'cz', storefrontAppId: 'cz-shop' };
const servingTuple = { ...tuple, marketId: 'sk' };

const request = (kind: RunnerRequest['request']['kind'], at = tuple): RunnerRequest => ({
  request: Schema.decodeUnknownSync(RequestSearchProjectionWorkPayloadSchema)(
    { ...at, kind },
    PROJECTION_WORK_PARSE_OPTIONS,
  ),
  requestId,
});

const lane = (overrides: Readonly<Record<string, Schema.Json>> = {}) => ({
  attributeRoleBindings: {},
  catalogBasis: null,
  coreActiveRevision: null,
  coreInvalidationRevision: null,
  coverageDigest: null,
  coverageSetId: null,
  laneId: servingLaneId,
  profileFingerprint: 'fingerprint',
  run: null,
  sealRevision: '1',
  sliceBasisKey: null,
  state: 'SERVING',
  validFromMs: null,
  validUntilMs: null,
  ...overrides,
});

const workJson = (servingLane = lane()) => ({
  activeGeneration: 0,
  configuration: null,
  slices: [
    {
      ...tuple,
      lanes: [],
      servingLaneId: null,
      sliceId: plannedSliceId,
      state: 'PLANNED',
    },
    {
      ...servingTuple,
      lanes: [servingLane],
      servingLaneId,
      sliceId: servingSliceId,
      state: 'ACTIVE',
    },
  ],
});

const descriptor: LaneDescriptor = {
  analyzerIdentity: 'none',
  attributeRoleBindings: {},
  configurationGeneration: 0,
  document: {
    facetOptions: Schema.decodeUnknownSync(FacetMappingOptionsSchema)({
      attributes: [],
      axes: [],
      brand: true,
      categories: true,
      variantAxes: true,
    }),
    lexicalAttributeRefs: [],
  },
  profileFingerprint: 'fingerprint',
  slice: Schema.decodeUnknownSync(GuestCoverageSliceSchema)({ channel: 'B2C', ...tuple }),
  structuredFor: () => ({ lexicalScope: () => {}, profile: () => {} }),
};

/** The two fixture slices: an enrolled one without a lane and a serving one with `servingLane`. */
const fixtureSlices = (servingLane = lane()) =>
  decodeLaneWork(workJson(servingLane)).pipe(
    Effect.flatMap((work) => {
      const [planned, serving] = work.slices;
      return planned === undefined || serving === undefined
        ? Effect.die('The fixture has two slices')
        : Effect.succeed({ planned, serving, work });
    }),
  );

const plannedLaneId = '00000000-0000-4000-8000-0000000000a1';
const requestedLane = fixtureSlices(lane({ laneId: plannedLaneId, sealRevision: '0', state: 'REQUESTED' })).pipe(
  Effect.flatMap(({ serving }) => {
    const [requested] = serving.lanes;
    return requested === undefined ? Effect.die('The fixture has a lane') : Effect.succeed(requested);
  }),
);

type Call = readonly [string, string];

/** Composition doubles: the claim mirrors chooseLane over the stored lanes, the build returns `outcome`. */
const fakePorts = (
  work: LaneWork,
  options: {
    readonly calls: Call[];
    readonly claim?: (target: LaneTarget) => LaneClaim;
    readonly failSlice?: string;
    readonly outcome?: 'ABANDONED' | 'ACTIVATED' | 'DEFERRED';
  },
): LaneBuildPorts<InstanceType<typeof CoreSearchProjectionUnavailable>> => ({
  build: (claim: ClaimedLane) =>
    Effect.sync(() => {
      options.calls.push(['build', claim.sliceId]);
      return options.outcome ?? 'ACTIVATED';
    }),
  claim: (target) =>
    Effect.gen(function* claim() {
      options.calls.push(['claim', `${target.sliceId}:${String(target.rebuild)}`]);
      if (options.claim !== undefined) {
        return options.claim(target);
      }
      const slice = work.slices.find(({ sliceId }) => sliceId === target.sliceId);
      if (slice === undefined) {
        return { kind: 'CURRENT' } satisfies LaneClaim;
      }
      const choice = chooseLane(slice, descriptor, target.rebuild);
      if (choice.kind === 'CURRENT' || choice.kind === 'PROMOTE') {
        return choice;
      }
      return {
        kind: 'BUILD',
        lane: choice.kind === 'CLAIM' ? choice.lane : yield* requestedLane,
        run: { generationKey: 'generation', rebuildVersion: '2', runId: 'run' },
        sliceId: slice.sliceId,
        sliceState: slice.state,
      } satisfies ClaimedLane;
    }),
  describe: (_work, slice) =>
    slice.sliceId === options.failSlice
      ? Effect.fail(
          new CoreSearchProjectionUnavailable({ code: 'core_search_projection_unavailable', reason: 'owner down' }),
        )
      : Effect.sync(() => {
          options.calls.push(['describe', slice.sliceId]);
          return descriptor;
        }),
  needsDocumentRebuild: () => Effect.succeed(false),
  promote: (promoted) =>
    Effect.sync(() => {
      options.calls.push(['promote', promoted.laneId]);
      return true;
    }),
  readWork: Effect.succeed(work),
});

const deadline = { deadlineMs: 60_000 };

it.effect(
  'an enrolled slice without a lane is requested, built, sealed and promoted; a serving slice is left alone',
  () =>
    Effect.gen(function* buildsTheEnrolledSlice() {
      const calls: Call[] = [];
      const { work } = yield* fixtureSlices();
      const result = yield* buildRequestedLanes(fakePorts(work, { calls }), { ...deadline, requests: [] });
      expect(result).toEqual({ pending: false });
      expect(calls).toEqual([
        ['describe', plannedSliceId],
        ['claim', `${plannedSliceId}:false`],
        ['build', plannedSliceId],
        ['promote', plannedLaneId],
      ]);
    }),
);

it.effect('an idle serving lane with an obsolete document layout is rebuilt and resealed without a REBUILD', () =>
  Effect.gen(function* upgradesServingDocuments() {
    const calls: Call[] = [];
    const { serving, work } = yield* fixtureSlices();
    const ports = fakePorts({ ...work, slices: [serving] }, { calls });
    const result = yield* buildRequestedLanes(
      { ...ports, needsDocumentRebuild: () => Effect.succeed(true) },
      { ...deadline, requests: [] },
    );
    expect(result).toEqual({ pending: false });
    expect(calls).toEqual([
      ['describe', servingSliceId],
      ['claim', `${servingSliceId}:true`],
      ['build', servingSliceId],
    ]);
  }),
);

it.effect('a REBUILD builds a new generation of the serving lane and reseals it in place without promotion', () =>
  Effect.gen(function* rebuildsInPlace() {
    const calls: Call[] = [];
    const { serving, work } = yield* fixtureSlices();
    const result = yield* buildRequestedLanes(fakePorts({ ...work, slices: [serving] }, { calls }), {
      ...deadline,
      requests: [request('REBUILD', servingTuple)],
    });
    expect(result).toEqual({ pending: false });
    expect(calls).toEqual([
      ['describe', servingSliceId],
      ['claim', `${servingSliceId}:true`],
      ['build', servingSliceId],
    ]);
  }),
);

it.effect('an open run of a serving lane is resumed even without a request', () =>
  Effect.gen(function* resumesAnOpenRun() {
    const calls: Call[] = [];
    const { serving, work } = yield* fixtureSlices(
      lane({ run: { generationKey: 'g', rebuildVersion: '3', runId: 'r' } }),
    );
    const result = yield* buildRequestedLanes(fakePorts({ ...work, slices: [serving] }, { calls }), {
      ...deadline,
      requests: [],
    });
    expect(result).toEqual({ pending: false });
    expect(calls.map(([step]) => step)).toEqual(['describe', 'claim', 'build']);
  }),
);

it.effect('a deferred or busy slice keeps the turn pending; an abandoned or failed one waits for the idle wake', () =>
  Effect.gen(function* keepsWorkPending() {
    const { work } = yield* fixtureSlices();
    const deferred: Call[] = [];
    expect(
      yield* buildRequestedLanes(fakePorts(work, { calls: deferred, outcome: 'DEFERRED' }), {
        ...deadline,
        requests: [],
      }),
    ).toEqual({ pending: true });
    expect(deferred.map(([step]) => step)).toEqual(['describe', 'claim', 'build']);

    const busy: Call[] = [];
    expect(
      yield* buildRequestedLanes(fakePorts(work, { calls: busy, claim: () => ({ kind: 'BUSY' }) }), {
        ...deadline,
        requests: [],
      }),
    ).toEqual({ pending: true });
    expect(busy.map(([step]) => step)).toEqual(['describe', 'claim']);

    const abandoned: Call[] = [];
    expect(
      yield* buildRequestedLanes(fakePorts(work, { calls: abandoned, outcome: 'ABANDONED' }), {
        ...deadline,
        requests: [],
      }),
    ).toEqual({ pending: false });
    expect(abandoned.map(([step]) => step)).toEqual(['describe', 'claim', 'build']);

    const failed: Call[] = [];
    expect(
      yield* buildRequestedLanes(fakePorts(work, { calls: failed, failSlice: plannedSliceId }), {
        ...deadline,
        requests: [request('REBUILD', servingTuple)],
      }),
    ).toEqual({ pending: false });
    expect(failed).toEqual([
      ['describe', servingSliceId],
      ['claim', `${servingSliceId}:true`],
      ['build', servingSliceId],
    ]);
  }),
);

it.effect('nothing is started after the turn deadline', () =>
  Effect.gen(function* stopsAtTheDeadline() {
    const calls: Call[] = [];
    const { work } = yield* fixtureSlices();
    yield* TestClock.setTime(60_000);
    const result = yield* buildRequestedLanes(fakePorts(work, { calls }), { ...deadline, requests: [] });
    expect(result).toEqual({ pending: true });
    expect(calls).toEqual([]);
  }),
);

it.effect('chooses the lane of exactly the active descriptor', () =>
  Effect.gen(function* choosesTheLane() {
    const { planned, serving } = yield* fixtureSlices();
    expect(chooseLane(planned, descriptor, false)).toEqual({ kind: 'REQUEST' });
    expect(chooseLane(serving, descriptor, false)).toEqual({ kind: 'CURRENT' });
    expect(chooseLane(serving, descriptor, true).kind).toBe('CLAIM');
    expect(chooseLane(serving, { ...descriptor, profileFingerprint: 'changed' }, false)).toEqual({ kind: 'REQUEST' });
    const verified = yield* fixtureSlices(lane({ state: 'VERIFIED' }));
    expect(chooseLane(verified.serving, descriptor, false).kind).toBe('PROMOTE');
  }),
);

const catalogBasis = {
  incarnation: servingLaneId,
  inventoryEpoch: '1',
  locale: tuple.languageTag,
  schemaVersion: '1',
  sourceEpoch: '1',
  tenantId,
} as const;
const servingLaneRow = {
  ...servingTuple,
  catalogBasis,
  coverageDigest: `v1-${'a'.repeat(64)}`,
  coverageSetId: '99999999-9999-4999-8999-999999999999',
  evidenceKey: '1:1:0',
  laneId: servingLaneId,
  releaseDeadlineMs: null,
  sliceBasisKey: `v1:${'a'.repeat(64)}`,
  validUntilMs: '4102444800000',
};
const catalogPage = (sourceEpoch: string) =>
  Schema.decodeUnknownSync(CatalogSearchSourceResponseSchema)({
    _tag: 'PAGE',
    basis: { ...catalogBasis, sourceEpoch },
    interval: { _tag: 'ROOT' },
    position: { _tag: 'SUFFIX_EXHAUSTED' },
    rows: [],
  });

const nameOf = (sql: string) =>
  Object.values(runRoutines).find((routine) => new RegExp(`\\b${routine.name}\\b`, 'u').test(sql))?.name ?? 'unknown';

/** A seller transaction whose routines answer from an in-memory lane table of the enrolled slice. */
const sqlFixture = (verified?: { current: boolean; readonly lane: ReturnType<typeof lane> }) => {
  const dialect = new PgDialect();
  const routines: { readonly name: string; readonly params: readonly unknown[] }[] = [];
  let stored: Schema.Json[] = verified === undefined ? [] : [verified.lane];
  const answer = (name: string, params: readonly unknown[]): readonly object[] => {
    if (name === runRoutines.readLaneWork.name) {
      const work = workJson();
      return [{ work: { ...work, slices: work.slices.slice(0, 1).map((slice) => ({ ...slice, lanes: stored })) } }];
    }
    if (name === runRoutines.requestLane.name) {
      if (verified?.current === true) {
        return [];
      }
      const [laneId, profileFingerprint] = params.slice(3);
      stored = [
        lane({
          laneId: String(laneId),
          profileFingerprint: String(profileFingerprint),
          sealRevision: '0',
          state: 'REQUESTED',
        }),
      ];
      return [{ applied: true }];
    }
    if (name === runRoutines.nextSliceVersion.name) {
      return [{ version: '7' }];
    }
    if (name === runRoutines.claimSliceRun.name) {
      return [{ runId: params[3] }];
    }
    if (name === runRoutines.readReconcileLanes.name) {
      return [servingLaneRow];
    }
    if (name === runRoutines.requestLaneRebuild.name) {
      return [{ requested: true }];
    }
    return name === runRoutines.recoverSeller.name ? [{ recovery_epoch: '2' }] : [];
  };
  const routineInvoker = scopedRoutineInvokerFromTransaction(
    (statement) => {
      const query = dialect.sqlToQuery(statement);
      const name = nameOf(query.sql);
      routines.push({ name, params: query.params });
      return Effect.succeed(answer(name, query.params));
    },
    { legalEntityId: seller, tenantId },
  );
  const unusedStore: RunnerStore = {
    acknowledge: () => Effect.die('unused'),
    claimLease: () => Effect.die('unused'),
    readRequests: () => Effect.die('unused'),
    release: () => Effect.die('unused'),
    rotateEnrollment: () => Effect.die('unused'),
  };
  const scope = { legalEntityId: seller, routineInvoker, tenantId };
  return {
    routines,
    withLease: <A, E, R>(work: (leased: typeof scope, store: RunnerStore) => Effect.Effect<A, E, R>) =>
      work(scope, unusedStore),
  };
};

const context = {
  attemptNumber: 1,
  claimId: 'claim',
  compositionRevision: '0'.repeat(64),
  deliveryId: 'delivery',
  domainEventId: 'event',
  messageId: 'message',
  producerModuleKey: 'commerce.search',
  tenantId,
  tenantSequenceNo: 1n,
  topic: 'commerce.search.projection-work-requested.v1',
  workerKey: 'commerce.search.run-search-projection-work',
} satisfies OutboxWorkerHandlerContext;

it.effect('the idle layout check compares the active Core generation with the effective descriptor', () =>
  Effect.gen(function* checksDocumentBinding() {
    const capabilities = yield* CommerceSearchCapabilities;
    const { serving, work } = yield* fixtureSlices();
    const { withLease } = sqlFixture();
    const legacy = {
      activeGenerationKey: 'live',
      activeRevision: '1',
      coverageVerified: true,
      coveredInvalidationRevision: '0',
      invalidationRevision: '0',
      latestProjectionVersion: '1',
      rebuildVersion: '1',
    };
    const portsFor = (state: CoreSearchGenerationState) =>
      deliveryLaneBuildPorts(
        {
          capabilities,
          context,
          leaseDurationMs: 300_000,
          owners: {
            catalog: () => Effect.die('unused'),
            coverage: () => Effect.die('unused'),
            sliceBasis: () => Effect.die('unused'),
          },
          runState: { forScope: makeRunState },
          seller: { legalEntityId: seller, tenantId },
          stores: {
            forRegistration: (registration) =>
              Effect.succeed({
                ...makeInMemoryCoreSearchProjectionStore([registration]),
                readGenerationForWorker: (unit, worker) => {
                  expect(unit).toMatchObject({ projection: { sliceKey: servingLaneId }, tenantId });
                  expect(worker).toBe(context);
                  return Effect.succeed(state);
                },
              }),
          },
        },
        { deadlineMs: 60_000, runnerId: 'runner', withLease },
      );
    const ports = portsFor(legacy);
    const active = yield* ports.describe(work, serving);
    const facetDictionaryBinding =
      active.structuredFor(servingLaneId).facetDictionaryBinding ??
      (yield* Effect.die('A new lane must register the dictionary layout'));
    expect(yield* ports.needsDocumentRebuild(work, serving)).toBe(true);
    expect(
      yield* portsFor({ ...legacy, facetDictionaryBinding: 'a'.repeat(64) }).needsDocumentRebuild(work, serving),
    ).toBe(true);
    expect(yield* portsFor({ ...legacy, facetDictionaryBinding }).needsDocumentRebuild(work, serving)).toBe(false);
  }).pipe(Effect.provide(commerceSearchCapabilitiesLayer(commerceSearchCapabilityStates))),
);

const claimPorts = (verified?: Parameters<typeof sqlFixture>[0]) =>
  Effect.gen(function* makeClaimPorts() {
    const capabilities = yield* CommerceSearchCapabilities;
    const { routines, withLease } = sqlFixture(verified);
    const ports = deliveryLaneBuildPorts(
      {
        capabilities,
        context,
        leaseDurationMs: 300_000,
        owners: {
          catalog: () => Effect.die('unused'),
          coverage: () => Effect.die('unused'),
          sliceBasis: () => Effect.die('unused'),
        },
        runState: { forScope: makeRunState },
        seller: { legalEntityId: seller, tenantId },
        stores: { forRegistration: () => Effect.die('unused') },
      },
      { deadlineMs: 60_000, runnerId: 'runner', withLease },
    );
    return { ports, routines };
  });

it.effect('the live claim requests the lane of the default descriptor, then claims a fresh run on it', () =>
  Effect.gen(function* claimsAFreshRun() {
    const { ports, routines } = yield* claimPorts();
    const work = yield* ports.readWork;
    const [enrolled] = work.slices;
    const slice = enrolled ?? (yield* Effect.die('The lane work has the enrolled slice'));
    const described = yield* ports.describe(work, slice);
    expect(described.analyzerIdentity).not.toBe('none');
    expect(described.slice).toEqual({ channel: 'B2C', ...tuple });
    const claimed = yield* ports.claim({ rebuild: false, sliceId: plannedSliceId }, described);
    const claim = claimed.kind === 'BUILD' ? claimed : yield* Effect.die(`Expected a claimed run, got ${claimed.kind}`);
    expect(claim.lane.profileFingerprint).toBe(described.profileFingerprint);
    expect(claim.lane.state).toBe('REQUESTED');
    expect(claim.run.rebuildVersion).toBe('7');
    expect(routines.map(({ name }) => name)).toEqual([
      runRoutines.readLaneWork.name,
      runRoutines.readLaneWork.name,
      runRoutines.requestLane.name,
      runRoutines.readLaneWork.name,
      runRoutines.nextSliceVersion.name,
      runRoutines.claimSliceRun.name,
    ]);
    expect(routines.at(-1)?.params.slice(2, 7)).toEqual([
      claim.lane.laneId,
      claim.run.runId,
      claim.run.generationKey,
      '7',
      'runner',
    ]);
  }).pipe(Effect.provide(commerceSearchCapabilitiesLayer(commerceSearchCapabilityStates))),
);

it.effect('a seal that expires at promotion leads to a fresh claim, not repeated promotion of the same lane', () =>
  Effect.gen(function* replacesExpiredCandidate() {
    const verified = { current: true, lane: lane({ laneId: plannedLaneId, state: 'VERIFIED' }) };
    const { ports, routines } = yield* claimPorts(verified);
    const target = { rebuild: false, sliceId: plannedSliceId };
    const first = yield* ports.claim(target, descriptor);
    const candidate = first.kind === 'PROMOTE' ? first.lane : yield* Effect.die(`Expected PROMOTE, got ${first.kind}`);
    expect(candidate.laneId).toBe(plannedLaneId);
    verified.current = false;
    expect(yield* ports.promote(candidate, descriptor)).toBe(false);
    const second = yield* ports.claim(target, descriptor);
    const replacement = second.kind === 'BUILD' ? second.lane : yield* Effect.die(`Expected BUILD, got ${second.kind}`);
    expect(replacement.laneId).not.toBe(plannedLaneId);
    expect(replacement.state).toBe('REQUESTED');
    expect(replacement.sealRevision).toBe('0');
    expect(routines.at(-1)?.params[2]).toBe(replacement.laneId);
  }).pipe(Effect.provide(commerceSearchCapabilitiesLayer(commerceSearchCapabilityStates))),
);

it.effect('a RECOVER installs the seller fence once per request and reports it committed', () =>
  Effect.gen(function* fencesTheSeller() {
    const { routines, withLease } = sqlFixture();
    const recover = recoverStep({ forScope: makeRunState });
    const input = {
      completeEnrollment: () => Effect.die('unused'),
      deadlineMs: 60_000,
      runnerId: 'runner',
      withLease,
    };
    expect(yield* recover({ ...input, requests: [] })).toEqual({ pending: false });
    expect(routines).toEqual([]);
    expect(yield* recover({ ...input, requests: [request('RECOVER'), request('RECOVER')] })).toEqual({
      pending: false,
      recoveryFenceCommitted: true,
    });
    expect(routines.map(({ name }) => name)).toEqual([runRoutines.recoverSeller.name]);
  }),
);

const catalogAt = (sourceEpoch: string) => ({
  catalog: () => Effect.succeed(catalogPage(sourceEpoch)),
  coverage: () => Effect.die('unused'),
  sliceBasis: () => Effect.die('unused'),
});
const turnOf = (withLease: ReturnType<typeof sqlFixture>['withLease']) => ({
  completeEnrollment: () => Effect.die('unused'),
  deadlineMs: 60_000,
  requests: [],
  runnerId: 'runner',
  withLease,
});

it.effect('every wake queues a rebuild of a serving lane whose Catalog basis moved, and only then', () =>
  Effect.gen(function* catchesUpOnCatalogChange() {
    const current = sqlFixture();
    expect(yield* catchUpStep(catalogAt('1'))(turnOf(current.withLease))).toEqual({ pending: false });
    expect(current.routines.map(({ name }) => name)).toEqual([runRoutines.readReconcileLanes.name]);

    const moved = sqlFixture();
    expect(yield* catchUpStep(catalogAt('2'))(turnOf(moved.withLease))).toEqual({ pending: false });
    expect(moved.routines.map(({ name }) => name)).toEqual([
      runRoutines.readReconcileLanes.name,
      runRoutines.requestLaneRebuild.name,
    ]);
    expect(moved.routines.at(-1)?.params.slice(2)).toEqual(['runner', servingLaneId, '1:1:0']);
  }),
);
