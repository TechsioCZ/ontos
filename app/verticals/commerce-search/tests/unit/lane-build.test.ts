import {
  GuestCoverageBuildResponseSchema,
  GuestCoverageSliceSchema,
} from '@app/assortment-contracts/guest-discovery-coverage';
import {
  CATALOG_SEARCH_REF_LIMIT,
  catalogSearchBasisStamp,
} from '@app/catalog-selection-contracts/catalog-search-basis';
import { GuestDiscoverySliceBasisOutcomeSchema } from '@app/commerce-customer-context-contracts/guest-projection-basis';
import { attestOutboxWorkerHandlerContext } from '@app/core-runtime/testing/outbox';
import { CatalogSearchSourceResponseSchema } from '@app/catalog-selection-contracts/catalog-search-source';
import {
  CoreSearchProjectionUnavailable,
  makeInMemoryCoreSearchProjectionStore,
  scopedRoutineInvokerFromTransaction,
} from '@app/core-runtime';
import type { CoreSearchGenerationState } from '@app/core-runtime';
import type { OutboxWorkerHandlerContext } from '@app/core-runtime/outbox/worker';
import { PgDialect } from 'drizzle-orm/pg-core';
import { Layer, Context, DateTime, Deferred, Effect, Fiber, Option, Predicate, Result, Schema } from 'effect';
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
import type {
  ClaimedLane,
  LaneBuildPorts,
  LaneClaim,
  LanePromotion,
  LaneTarget,
} from '../../src/projection/lane-build/build.ts';
import { BUSINESS_DEFAULTS_VERSION, BusinessDefaultsCatalog } from '../../src/configuration/policy/defaults.ts';
import { FacetMappingOptionsSchema } from '../../src/facets/evidence.ts';
import {
  decodeLaneWork,
  effectiveOptions,
  laneMerchandisingHorizons,
} from '../../src/projection/lane-build/descriptor.ts';
import type { LaneDescriptor, LaneWork, LaneWorkLane } from '../../src/projection/lane-build/descriptor.ts';
import { deliveryLaneBuildPorts } from '../../src/projection/lane-build/live.ts';
import type { CounterpartyDiscoverySources } from '../../src/projection/owner-sources/counterparty.ts';
import { catchUpStep, reconcileStep, recoverStep } from '../../src/projection/lane-build/maintenance.ts';
import { discoveryProjectionUnit } from '../../src/projection/run/registration.ts';
import { runRoutines } from '../../src/projection/run/routines.sql.ts';
import { makeRunState } from '../../src/projection/run/run-state.ts';
import type { RunnerRequest, RunnerStore } from '../../src/projection/runner/run.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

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
  initialDefaultsVersion: BUSINESS_DEFAULTS_VERSION,
  slices: [
    {
      ...tuple,
      channel: 'B2C',
      counterpartyId: null,
      lanes: [],
      servingLaneId: null,
      sliceId: plannedSliceId,
      state: 'PLANNED',
      storefrontApplicationId: null,
    },
    {
      ...servingTuple,
      channel: 'B2C',
      counterpartyId: null,
      lanes: [servingLane],
      servingLaneId,
      sliceId: servingSliceId,
      state: 'ACTIVE',
      storefrontApplicationId: null,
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

/** The Guest fixtures never reach a company owner. */
const noCompanies: CounterpartyDiscoverySources = {
  coverage: () => Effect.die('unused'),
  enrolledCounterparties: () => Effect.die('unused'),
  sliceBasis: () => Effect.die('unused'),
};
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
    readonly promotion?: LanePromotion;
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
      return options.promotion ?? 'SERVING';
    }),
  readWork: Effect.succeed(work),
});

const deadline = { completeRebuild: () => Effect.void, deadlineMs: 60_000 };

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

it.effect('a serving REBUILD stays pending through abandonment and owner failure until redelivery succeeds', () =>
  Effect.gen(function* retriesServingRebuild() {
    const { serving, work } = yield* fixtureSlices();
    const servingWork = { ...work, slices: [serving] };
    const delivery = { ...deadline, requests: [request('REBUILD', servingTuple)] };
    const calls: Call[] = [];
    const attempt = [
      ['describe', servingSliceId],
      ['claim', `${servingSliceId}:true`],
      ['build', servingSliceId],
    ];
    expect(yield* buildRequestedLanes(fakePorts(servingWork, { calls, outcome: 'ABANDONED' }), delivery)).toEqual({
      pending: true,
    });
    expect(calls).toEqual(attempt);
    expect(yield* buildRequestedLanes(fakePorts(servingWork, { calls, failSlice: servingSliceId }), delivery)).toEqual({
      pending: true,
    });
    expect(yield* buildRequestedLanes(fakePorts(servingWork, { calls }), delivery)).toEqual({ pending: false });
    expect(calls).toEqual([...attempt, ...attempt]);
  }),
);

it.effect('finishes only the successful sibling of a failed requested rebuild', () =>
  Effect.gen(function* partialRebuild() {
    const { work } = yield* fixtureSlices();
    const successful = request('REBUILD', servingTuple);
    const failed = { ...request('REBUILD'), requestId: plannedSliceId };
    const acknowledged: string[] = [];
    const result = yield* buildRequestedLanes(fakePorts(work, { calls: [], failSlice: plannedSliceId }), {
      ...deadline,
      completeRebuild: (ids) =>
        Effect.sync(() => {
          acknowledged.push(...ids);
        }),
      requests: [failed, successful],
    });
    expect(result).toEqual({ pending: true });
    expect(acknowledged).toEqual([successful.requestId]);
  }),
);

it.effect('persists the first requested rebuild before the second build can exhaust the turn', () =>
  Effect.gen(function* stalledSibling() {
    const { work } = yield* fixtureSlices();
    const ports = fakePorts(work, { calls: [] });
    const stalled = yield* Deferred.make<boolean>();
    const acknowledged: string[] = [];
    const fiber = yield* buildRequestedLanes(
      {
        ...ports,
        build: (claim, binding) =>
          claim.sliceId === servingSliceId
            ? Deferred.succeed(stalled, true).pipe(Effect.andThen(Effect.never))
            : ports.build(claim, binding),
      },
      {
        ...deadline,
        completeRebuild: (ids) =>
          Effect.sync(() => {
            acknowledged.push(...ids);
          }),
        requests: [request('REBUILD'), { ...request('REBUILD', servingTuple), requestId: servingSliceId }],
      },
    ).pipe(Effect.forkChild);
    yield* TestClock.withLive(Deferred.await(stalled).pipe(Effect.timeout(2000)));
    expect(acknowledged).toEqual([requestId]);
    yield* Fiber.interrupt(fiber);
    expect(acknowledged).toEqual([requestId]);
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

/** The sealed lane of the enrolled slice, not promoted yet. */
const sealedPlannedLane = fixtureSlices(lane({ laneId: plannedLaneId, state: 'VERIFIED' })).pipe(
  Effect.flatMap(({ serving }) => {
    const [sealed] = serving.lanes;
    return sealed === undefined ? Effect.die('The fixture has a lane') : Effect.succeed(sealed);
  }),
);

/*
 * A group unit that does not serve yet holds a lane's promotion back (D26 section 4), but never the runner: the turn
 * is not pending (no short wake), a REBUILD whose lane is sealed is finished, and the promotion is tried again at the
 * seller's ordinary wakes, which also retry the group build, until the unit serves.
 */
it.effect('a lane that waits for its group units leaves the turn idle, finishes its REBUILD and promotes later', () =>
  Effect.gen(function* waitsForGroupUnits() {
    const { planned, work } = yield* fixtureSlices();
    const acknowledged: string[] = [];
    const calls: Call[] = [];
    const rebuild = {
      ...deadline,
      completeRebuild: (ids: readonly string[]) =>
        Effect.sync(() => {
          acknowledged.push(...ids);
        }),
      requests: [request('REBUILD')],
    };
    expect(
      yield* buildRequestedLanes(fakePorts({ ...work, slices: [planned] }, { calls, promotion: 'WAITING' }), rebuild),
    ).toEqual({ pending: false });
    expect(calls).toEqual([
      ['describe', plannedSliceId],
      ['claim', `${plannedSliceId}:true`],
      ['build', plannedSliceId],
      ['promote', plannedLaneId],
    ]);
    expect(acknowledged).toEqual([requestId]);

    // Each later wake retries only the promotion of the sealed lane: no new build, no short wake.
    const sealed = { ...work, slices: [{ ...planned, lanes: [yield* sealedPlannedLane] }] };
    const waiting: Call[] = [];
    const idle = { ...deadline, requests: [] };
    expect(yield* buildRequestedLanes(fakePorts(sealed, { calls: waiting, promotion: 'WAITING' }), idle)).toEqual({
      pending: false,
    });
    const retry = [
      ['describe', plannedSliceId],
      ['claim', `${plannedSliceId}:false`],
      ['promote', plannedLaneId],
    ];
    expect(waiting).toEqual(retry);
    const served: Call[] = [];
    expect(yield* buildRequestedLanes(fakePorts(sealed, { calls: served }), idle)).toEqual({ pending: false });
    expect(served).toEqual(retry);
  }),
);

it.effect('a sealed successor of a serving slice is retried at every idle wake until its group units serve', () =>
  Effect.gen(function* retriesSuccessor() {
    const fixture = workJson(lane({ profileFingerprint: 'previous' }));
    const [, servingSlice] = fixture.slices;
    const work = yield* decodeLaneWork({
      ...fixture,
      slices: [
        {
          ...servingSlice,
          lanes: [lane({ profileFingerprint: 'previous' }), lane({ laneId: plannedLaneId, state: 'VERIFIED' })],
        },
      ],
    });
    const idle = { ...deadline, requests: [] };
    const retry = [
      ['describe', servingSliceId],
      ['claim', `${servingSliceId}:false`],
      ['promote', plannedLaneId],
    ];
    const waiting: Call[] = [];
    expect(yield* buildRequestedLanes(fakePorts(work, { calls: waiting, promotion: 'WAITING' }), idle)).toEqual({
      pending: false,
    });
    expect(waiting).toEqual(retry);
    const served: Call[] = [];
    expect(yield* buildRequestedLanes(fakePorts(work, { calls: served }), idle)).toEqual({ pending: false });
    expect(served).toEqual(retry);
  }),
);

it.effect('a promotion refused for another reason keeps the turn pending, as before', () =>
  Effect.gen(function* refusedPromotion() {
    const { planned, work } = yield* fixtureSlices();
    const calls: Call[] = [];
    expect(
      yield* buildRequestedLanes(fakePorts({ ...work, slices: [planned] }, { calls, promotion: 'REFUSED' }), {
        ...deadline,
        requests: [],
      }),
    ).toEqual({ pending: true });
    expect(calls.at(-1)).toEqual(['promote', plannedLaneId]);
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
  counterpartyId: null,
  coverageDigest: `v1-${'a'.repeat(64)}`,
  coverageSetId: '99999999-9999-4999-8999-999999999999',
  evidenceKey: '7:3:2',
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

const RunStatusSchema = Schema.Literals(['ABANDONED', 'ACTIVATED', 'RUNNING']);
const decodeBuildCoverage = Schema.decodeUnknownSync(GuestCoverageBuildResponseSchema);
const ReleaseDeadlineParameterSchema = Schema.Struct({
  value: Schema.Struct({ releaseDeadline: Schema.String }),
});

interface BuildRunState {
  runStatus: typeof RunStatusSchema.Type;
}

const answerBuildRunState = (
  name: string,
  params: readonly unknown[],
  state: BuildRunState,
): readonly object[] | undefined => {
  if (name === runRoutines.readClaimStatus.name) {
    return [{ claimStatus: state.runStatus }];
  }
  if (name === runRoutines.readRunRecord.name) {
    return [{ current: true, laneId: servingLaneId, records: {}, recoveryEpoch: '0', status: state.runStatus }];
  }
  if (
    name === runRoutines.writeRunRecord.name ||
    name === runRoutines.recordRunPage.name ||
    name === runRoutines.stageLaneSuccessor.name ||
    name === runRoutines.sealLane.name
  ) {
    return [{ applied: true }];
  }
  if (name === runRoutines.finishRun.name) {
    state.runStatus = Schema.decodeUnknownSync(RunStatusSchema)(params[4]);
    return [{ applied: true }];
  }
  return undefined;
};

/** A seller transaction whose routines answer from an in-memory lane table of the enrolled slice. */
const sqlFixture = (
  verified?: { current: boolean; readonly lane: ReturnType<typeof lane> },
  options?: { readonly work?: () => Schema.Json },
) => {
  const dialect = new PgDialect();
  const routines: { readonly name: string; readonly params: readonly unknown[] }[] = [];
  let stored: Schema.Json[] = verified === undefined ? [] : [verified.lane];
  const buildRun: BuildRunState = { runStatus: 'RUNNING' };
  const answer = (name: string, params: readonly unknown[]): readonly object[] => {
    const buildAnswer = answerBuildRunState(name, params, buildRun);
    if (buildAnswer !== undefined) {
      return buildAnswer;
    }
    if (name === runRoutines.readLaneWork.name) {
      if (options?.work !== undefined) {
        return [{ work: options.work() }];
      }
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
    if (name === runRoutines.readReconcileSchedule.name) {
      return [{ dueAtMs: null, noticeGeneration: '0', pass: null }];
    }
    if (name === runRoutines.writeReconcilePass.name) {
      return [{ dueAtMs: params[4], noticeGeneration: '0' }];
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

const installedCapabilities = Layer.build(commerceSearchCapabilitiesLayer(commerceSearchCapabilityStates)).pipe(
  Effect.map(Context.get(CommerceSearchCapabilities)),
);

it.effect('the idle layout check compares the active Core generation with the effective descriptor', () =>
  Effect.gen(function* checksDocumentBinding() {
    const capabilities = yield* installedCapabilities;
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
          companies: noCompanies,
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
            forRetirement: () => Effect.die('unused'),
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
  }),
);

/** A host that installs neither group owner: no Category or Content unit is ever wanted. */
const withoutGroupOwners = {
  ...commerceSearchCapabilityStates,
  'catalog.category-public': { kind: 'not_installed' },
  'content.publication': { kind: 'not_installed' },
} as const;

const claimPorts = (verified?: Parameters<typeof sqlFixture>[0], states = commerceSearchCapabilityStates) =>
  Effect.gen(function* makeClaimPorts() {
    const capabilities = Context.get(
      yield* Layer.build(commerceSearchCapabilitiesLayer(states)),
      CommerceSearchCapabilities,
    );
    const { routines, withLease } = sqlFixture(verified);
    const ports = deliveryLaneBuildPorts(
      {
        capabilities,
        companies: noCompanies,
        context,
        leaseDurationMs: 300_000,
        owners: {
          catalog: () => Effect.die('unused'),
          coverage: () => Effect.die('unused'),
          sliceBasis: () => Effect.die('unused'),
        },
        runState: { forScope: makeRunState },
        seller: { legalEntityId: seller, tenantId },
        stores: { forRegistration: () => Effect.die('unused'), forRetirement: () => Effect.die('unused') },
      },
      { deadlineMs: 60_000, runnerId: 'runner', withLease },
    );
    return { ports, routines };
  });

it.effect('the lane release horizons carry the earliest future merchandising edge of its storefront and language', () =>
  Effect.gen(function* laneHorizons() {
    const productRef = {
      moduleId: 'commerce.catalog',
      resourceId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      resourceType: 'commerce.catalog.product',
      tenantId,
    } as const;
    const rule = (id: string, extra: Readonly<Record<string, Schema.Json>> = {}) => ({
      amount: 10,
      id,
      kind: 'BOOST',
      priority: 0,
      revision: '1',
      selector: { kind: 'PRODUCT', ref: productRef },
      ...extra,
    });
    const work = yield* decodeLaneWork({
      activeGeneration: 1,
      configuration: {
        businessDefaultsVersion: BUSINESS_DEFAULTS_VERSION,
        merchandising: {
          layers: [
            {
              kind: 'TENANT',
              rules: [
                rule('tenant-end', { endsAt: 4000 }),
                rule('tenant-start', { startsAt: 5000 }),
                rule('tenant-past', { endsAt: 500 }),
                rule('tenant-always'),
              ],
            },
            {
              kind: 'STOREFRONT',
              rules: [
                rule('shop-start', { startsAt: 3000 }),
                rule('shop-other-language', {
                  condition: { languageTag: 'en', manuallyAuthoredText: 'vrtacka' },
                  startsAt: 2500,
                }),
                rule('shop-past-condition', {
                  condition: { languageTag: 'cs-CZ', manuallyAuthoredText: 'vrtacka' },
                  endsAt: 600,
                  startsAt: 100,
                }),
              ],
              storefrontAppId: 'cz-shop',
            },
            { kind: 'STOREFRONT', rules: [rule('other-shop', { startsAt: 2000 })], storefrontAppId: 'other-shop' },
          ],
          schemaVersion: 1,
        },
        options: { layers: [], schemaVersion: 1 },
        revisionId: 'revision-1',
      },
      initialDefaultsVersion: BUSINESS_DEFAULTS_VERSION,
      slices: [],
    });
    const horizons = yield* laneMerchandisingHorizons({
      now: 1000,
      slice: { languageTag: tuple.languageTag, storefrontAppId: tuple.storefrontAppId },
      tenantId,
      work,
    });
    expect(horizons.map((edge) => DateTime.toEpochMillis(edge))).toEqual([3000, 4000, 5000]);
  }),
);

const releaseDeadlineMs = 1_800_000_000_000;
const merchandisingBuildNowMs = 1_700_000_000_000;
const merchandisingGenerationKey = '00000000-0000-4000-8000-0000000000c1';
const merchandisingRunId = '00000000-0000-4000-8000-0000000000d1';

const merchandisingBuildWork = (activeGeneration: number) => ({
  activeGeneration,
  configuration: {
    businessDefaultsVersion: BUSINESS_DEFAULTS_VERSION,
    merchandising: {
      layers: [
        {
          kind: 'STOREFRONT',
          rules: [
            {
              amount: 10,
              endsAt: releaseDeadlineMs,
              id: 'storefront-end',
              kind: 'BOOST',
              priority: 0,
              revision: '1',
              selector: {
                kind: 'PRODUCT',
                ref: {
                  moduleId: 'commerce.catalog',
                  resourceId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
                  resourceType: 'commerce.catalog.product',
                  tenantId,
                },
              },
            },
          ],
          storefrontAppId: tuple.storefrontAppId,
        },
      ],
      schemaVersion: 1,
    },
    options: { layers: [], schemaVersion: 1 },
    revisionId: 'revision-1',
  },
  initialDefaultsVersion: BUSINESS_DEFAULTS_VERSION,
  slices: [
    {
      ...tuple,
      channel: 'B2C',
      counterpartyId: null,
      lanes: [
        {
          attributeRoleBindings: {},
          catalogBasis: null,
          coreActiveRevision: null,
          coreInvalidationRevision: null,
          coverageDigest: null,
          coverageSetId: null,
          laneId: plannedLaneId,
          profileFingerprint: 'fingerprint',
          run: { generationKey: merchandisingGenerationKey, rebuildVersion: '1', runId: merchandisingRunId },
          sealRevision: '0',
          sliceBasisKey: null,
          state: 'REQUESTED',
          validFromMs: null,
          validUntilMs: null,
        },
      ],
      servingLaneId: null,
      sliceId: plannedSliceId,
      state: 'PLANNED',
      storefrontApplicationId: null,
    },
  ],
});

const merchandisingBuildFixture = (work: () => Schema.Json) =>
  Effect.gen(function* fixture() {
    const capabilities = yield* installedCapabilities;
    const worker = attestOutboxWorkerHandlerContext({
      ...context,
      consumerModuleKey: 'commerce.search',
      legalEntityScope: 'required',
    });
    const basis = {
      incarnation: plannedSliceId,
      inventoryEpoch: '1',
      locale: tuple.languageTag,
      schemaVersion: '1',
      sourceEpoch: '1',
      tenantId,
    } as const;
    const catalogAnswer = yield* Schema.decodeUnknownEffect(CatalogSearchSourceResponseSchema)({
      _tag: 'PAGE',
      basis,
      interval: { _tag: 'ROOT' },
      position: { _tag: 'SUFFIX_EXHAUSTED' },
      rows: [],
    });
    const seal = {
      catalogBasis: catalogSearchBasisStamp(basis),
      classificationBasis: 'classification-1',
      digest: `v1-${'a'.repeat(64)}`,
      policyEpoch: 'policy-1',
      setId: merchandisingRunId,
      sliceBasisKey: 'slice-1',
      validFrom: '1970-01-01T00:00:00.000Z',
      validUntil: '2099-01-01T00:00:00.000Z',
    };
    const { routines, withLease } = sqlFixture(undefined, { work });
    const ports = deliveryLaneBuildPorts(
      {
        capabilities,
        companies: noCompanies,
        context: worker,
        leaseDurationMs: 300_000,
        owners: {
          catalog: () => Effect.succeed(catalogAnswer),
          coverage: (coverageRequest) => {
            if (coverageRequest.step === 'BEGIN') {
              return Effect.succeed(
                decodeBuildCoverage({
                  buildId: coverageRequest.buildId,
                  outcome: 'STARTED',
                  sliceBasisKey: 'slice-1',
                  step: 'BEGIN',
                }),
              );
            }
            if (coverageRequest.step === 'PAGE') {
              return Effect.succeed(
                decodeBuildCoverage({
                  buildId: coverageRequest.buildId,
                  includedProductRefs: [],
                  outcome: 'STAGED',
                  pageOrdinal: coverageRequest.pageOrdinal,
                  step: 'PAGE',
                }),
              );
            }
            if (coverageRequest.step === 'SEAL') {
              return Effect.succeed(decodeBuildCoverage({ outcome: 'SEALED', seal, step: 'SEAL' }));
            }
            if (coverageRequest.step === 'STATUS') {
              return Effect.succeed(decodeBuildCoverage({ outcome: 'CURRENT', seal, step: 'STATUS' }));
            }
            return Effect.die(`Unexpected coverage step ${coverageRequest.step}`);
          },
          sliceBasis: () => Effect.die('unused'),
        },
        runState: { forScope: makeRunState },
        seller: { legalEntityId: seller, tenantId },
        stores: {
          forRegistration: (registration) => Effect.succeed(makeInMemoryCoreSearchProjectionStore([registration])),
          forRetirement: () => Effect.die('unused'),
        },
      },
      { deadlineMs: merchandisingBuildNowMs + 60_000, runnerId: 'runner', withLease },
    );
    const decodedWork = yield* decodeLaneWork(work());
    const [slice] = decodedWork.slices;
    if (slice === undefined) {
      return yield* Effect.die('The build work has a slice');
    }
    const [buildLane] = slice.lanes;
    if (buildLane === undefined) {
      return yield* Effect.die('The build work has a lane');
    }
    const run = Option.getOrUndefined(buildLane.run);
    if (run === undefined) {
      return yield* Effect.die('The build lane has a run');
    }
    const claimed = {
      kind: 'BUILD',
      lane: buildLane,
      run,
      sliceId: plannedSliceId,
      sliceState: 'PLANNED',
    } satisfies ClaimedLane;
    return { claimed, descriptor: yield* ports.describe(decodedWork, slice), ports, routines };
  });

it.effect('the lane build stages and publishes the scheduled merchandising release deadline', () =>
  Effect.gen(function* stagesAndPublishesDeadline() {
    yield* TestClock.setTime(merchandisingBuildNowMs);
    const work = merchandisingBuildWork(1);
    const { claimed, descriptor: buildDescriptor, ports, routines } = yield* merchandisingBuildFixture(() => work);
    expect(yield* ports.build(claimed, buildDescriptor)).toBe('ACTIVATED');
    const staged = routines.filter(({ name }) => name === runRoutines.stageLaneSuccessor.name);
    expect(staged).toHaveLength(1);
    const publication = routines.filter(
      ({ name, params }) => name === runRoutines.writeRunRecord.name && params[4] === 'publication',
    );
    expect(publication).toHaveLength(1);
    const expected = DateTime.formatIso(DateTime.makeUnsafe(releaseDeadlineMs));
    const stagedParameter = yield* Schema.decodeUnknownEffect(ReleaseDeadlineParameterSchema)(staged[0]?.params[3]);
    const publicationParameter = yield* Schema.decodeUnknownEffect(ReleaseDeadlineParameterSchema)(
      publication[0]?.params[6],
    );
    expect(stagedParameter.value.releaseDeadline).toBe(expected);
    expect(publicationParameter.value.releaseDeadline).toBe(expected);
  }).pipe(withStandInDatabaseClock),
);

it.effect('the lane build fails as unavailable when the active configuration generation moves', () =>
  Effect.gen(function* failsMovedGeneration() {
    yield* TestClock.setTime(merchandisingBuildNowMs);
    let work = merchandisingBuildWork(1);
    const { claimed, descriptor: buildDescriptor, ports } = yield* merchandisingBuildFixture(() => work);
    work = merchandisingBuildWork(2);
    expect(yield* Effect.flip(ports.build(claimed, buildDescriptor))).toMatchObject({
      cause: {
        code: 'core_search_projection_unavailable',
        reason: expect.any(String),
      },
      code: 'core_search_projection_unavailable',
      reason: expect.any(String),
    });
  }),
);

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
  }),
);

it.effect('a seal that expires at promotion leads to a fresh claim, not repeated promotion of the same lane', () =>
  Effect.gen(function* replacesExpiredCandidate() {
    const verified = { current: true, lane: lane({ laneId: plannedLaneId, state: 'VERIFIED' }) };
    const { ports, routines } = yield* claimPorts(verified, withoutGroupOwners);
    const target = { rebuild: false, sliceId: plannedSliceId };
    const first = yield* ports.claim(target, descriptor);
    const candidate = first.kind === 'PROMOTE' ? first.lane : yield* Effect.die(`Expected PROMOTE, got ${first.kind}`);
    expect(candidate.laneId).toBe(plannedLaneId);
    verified.current = false;
    expect(yield* ports.promote(candidate, descriptor)).toBe('REFUSED');
    const second = yield* ports.claim(target, descriptor);
    const replacement = second.kind === 'BUILD' ? second.lane : yield* Effect.die(`Expected BUILD, got ${second.kind}`);
    expect(replacement.laneId).not.toBe(plannedLaneId);
    expect(replacement.state).toBe('REQUESTED');
    expect(replacement.sealRevision).toBe('0');
    expect(routines.at(-1)?.params[2]).toBe(replacement.laneId);
    // This host answers no Category or Content group, so no group unit is wanted: only the seal refused the lane.
  }),
);

/*
 * Point 2 of the C12 review: a lane can wait for its group units longer than its seal is valid. The claim at each
 * wake decides with the database clock: a sealed lane whose seal or release deadline passed is retired and built
 * afresh (`request_lane`), never promoted; the fresh lane waits again and serves once the units serve.
 */
it.effect('a lane whose seal expires while it waits for its group units is rebuilt, then serves once they serve', () =>
  Effect.gen(function* expiresWhileWaiting() {
    const verified = { current: true, lane: lane({ laneId: plannedLaneId, state: 'VERIFIED' }) };
    const { ports, routines } = yield* claimPorts(verified);
    const built: string[] = [];
    const promoted: string[] = [];
    const waiting: LaneBuildPorts<InstanceType<typeof CoreSearchProjectionUnavailable>> = {
      ...ports,
      build: (claim) =>
        Effect.sync(() => {
          built.push(claim.lane.laneId);
          return 'ACTIVATED' as const;
        }),
      describe: () => Effect.succeed(descriptor),
    };
    const idle = { ...deadline, requests: [] };
    // Sealed and current: the promotion waits for the Category and Content units, nothing is built again.
    expect(yield* buildRequestedLanes(waiting, idle)).toEqual({ pending: false });
    expect(built).toEqual([]);
    expect(routines.map(({ name }) => name)).toContain(runRoutines.readGroupUnits.name);
    // The seal passed during the wait: the claim retires the lane and builds a fresh one, which waits again.
    verified.current = false;
    expect(yield* buildRequestedLanes(waiting, idle)).toEqual({ pending: false });
    const [fresh] = built;
    expect(built).toHaveLength(1);
    expect(fresh).not.toBe(plannedLaneId);
    // The units serve: the next wake promotes the fresh lane.
    const serving = {
      ...waiting,
      promote: (candidate: LaneWorkLane) =>
        Effect.sync((): LanePromotion => {
          promoted.push(candidate.laneId);
          return 'SERVING';
        }),
    };
    expect(yield* buildRequestedLanes(serving, idle)).toEqual({ pending: false });
    expect(promoted).toEqual([fresh]);
  }),
);

it.effect('a RECOVER installs the seller fence once per request and reports it committed', () =>
  Effect.gen(function* fencesTheSeller() {
    const { routines, withLease } = sqlFixture();
    const recover = recoverStep({ forScope: makeRunState });
    const input = {
      completeEnrollment: () => Effect.die('unused'),
      completeRebuild: () => Effect.die('unused'),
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
  completeRebuild: () => Effect.die('unused'),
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
    expect(moved.routines.at(-1)?.params.slice(2)).toEqual(['runner', servingLaneId, '7:3:2']);
  }),
);

const servingSlice = { channel: 'B2C', ...servingTuple } as const;
const productRef = {
  moduleId: 'commerce.catalog',
  resourceId: requestId,
  resourceType: 'commerce.catalog.product',
  tenantId,
};
const candidateHead = { _tag: 'CANDIDATE_PART', docDigest: 'b'.repeat(64), part: 0, parts: 2, productRef, text: '{' };

const reconcileServing = Effect.fnUntraced(function* reconcileServing(
  mode: 'empty' | 'drift' | 'unavailable' | 'matching' | 'changed',
) {
  const { routines, withLease } = sqlFixture();
  const worker = attestOutboxWorkerHandlerContext({
    ...context,
    consumerModuleKey: 'commerce.search',
    legalEntityScope: 'required',
  });
  const unit = yield* discoveryProjectionUnit({ laneId: servingLaneId, tenantId });
  const published = mode === 'matching' || mode === 'changed';
  const reads: string[] = [];
  const reconcile = reconcileStep(
    {
      companies: noCompanies,
      context: worker,
      owners: {
        catalog: (query) =>
          Effect.gen(function* catalog() {
            if (Predicate.isTagged(query, 'BY_REFS')) {
              reads.push('refs');
              expect(query.productRefs).toEqual([productRef]);
              return yield* Schema.decodeUnknownEffect(CatalogSearchSourceResponseSchema)({
                _tag: 'REFS',
                basis: catalogBasis,
                rows: [candidateHead],
              }).pipe(Effect.orDie);
            }
            expect(Predicate.isTagged(query, 'ROOT')).toBe(true);
            expect(query).toMatchObject({ limit: 1, locale: catalogBasis.locale });
            return published
              ? yield* Schema.decodeUnknownEffect(CatalogSearchSourceResponseSchema)({
                  _tag: 'PAGE',
                  basis: catalogBasis,
                  interval: { _tag: 'ROOT', throughProductId: productRef.resourceId },
                  position: { _tag: 'SUFFIX_EXHAUSTED' },
                  rows: [candidateHead],
                }).pipe(Effect.orDie)
              : catalogPage('1');
          }),
        coverage: (query) =>
          Effect.gen(function* coverage() {
            const seal = { digest: servingLaneRow.coverageDigest, setId: servingLaneRow.coverageSetId };
            expect(query).toEqual({ seal, slice: servingSlice, step: 'STATUS' });
            return yield* Schema.decodeUnknownEffect(GuestCoverageBuildResponseSchema)({
              outcome: 'CURRENT',
              seal: {
                ...seal,
                catalogBasis: catalogSearchBasisStamp(catalogBasis),
                classificationBasis: 'classification-1',
                policyEpoch: 'policy-1',
                sliceBasisKey: servingLaneRow.sliceBasisKey,
                validFrom: '1970-01-01T00:00:00.000Z',
                validUntil: '2100-01-01T00:00:00.000Z',
              },
              step: 'STATUS',
            }).pipe(Effect.orDie);
          }),
        sliceBasis: (query) =>
          Effect.gen(function* sliceBasis() {
            expect(query).toEqual(servingSlice);
            return yield* Schema.decodeUnknownEffect(GuestDiscoverySliceBasisOutcomeSchema)({
              basis: {
                basisKey: servingLaneRow.sliceBasisKey,
                interval: {},
                revisions: {
                  marketAssociationId: 'association',
                  marketAssociationRevision: 1,
                  marketDefinitionRevisionId: 'definition',
                  registryOwnerRevision: 'registry',
                },
                storefrontApplicationId: plannedSliceId,
                tuple: { ...servingSlice, sellingLegalEntityId: seller, tenantId },
              },
              outcome: 'ELIGIBLE_PROJECTION_BASIS',
            }).pipe(Effect.orDie);
          }),
      },
      seller: { legalEntityId: seller, tenantId },
      stores: {
        forRegistration: (registration) =>
          Effect.succeed({
            ...makeInMemoryCoreSearchProjectionStore([registration]),
            readRebuildPageForWorker: (page, verified) =>
              Effect.gen(function* readPage() {
                reads.push('core');
                expect(verified).toBe(worker);
                expect(page).toEqual({
                  expectedActiveRevision: '3',
                  expectedInvalidationRevision: '2',
                  limit: CATALOG_SEARCH_REF_LIMIT,
                  offset: 0,
                  unit,
                });
                if (mode === 'unavailable') {
                  return yield* new CoreSearchProjectionUnavailable({
                    code: 'core_search_projection_unavailable',
                    reason: 'Core offline',
                  });
                }
                if (mode === 'drift') {
                  return 'drift' as const;
                }
                return published
                  ? [
                      {
                        resourceId: productRef.resourceId,
                        sourceRevision: mode === 'matching' ? candidateHead.docDigest : 'c'.repeat(64),
                      },
                    ]
                  : [];
              }),
          }),
        forRetirement: () => Effect.die('unused'),
      },
    },
    () => Effect.void,
  );
  const result = yield* reconcile(turnOf(withLease));
  expect(reads).toEqual(published ? ['core', 'refs'] : ['core']);
  expect(result.pending).toBe(mode === 'unavailable');
  const rebuilds = routines.filter(({ name }) => name === runRoutines.requestLaneRebuild.name);
  expect(rebuilds.map(({ params }) => params.slice(2))).toEqual(
    mode === 'drift' || mode === 'changed' ? [['runner', servingLaneId, servingLaneRow.evidenceKey]] : [],
  );
});

it.effect('a verified empty Core publication needs no rebuild', () => reconcileServing('empty'));
it.effect('missing Core entries queue one rebuild fenced by the serving lane evidence', () =>
  reconcileServing('drift'),
);
it.effect('Core unavailability keeps the pass pending without requesting a rebuild', () =>
  reconcileServing('unavailable'),
);
it.effect('reconciliation compares published revisions with Catalog BY_REFS even at stable epochs', () =>
  Effect.forEach(['matching', 'changed'] as const, reconcileServing, { discard: true }),
);

it.effect(
  'builds a Tenant that never activated settings at its head pin, and an activated one at its revision pin',
  () =>
    Effect.gen(function* buildAtPin() {
      const scope = { languageTag: tuple.languageTag, storefrontAppId: tuple.storefrontAppId, tenantId };
      const contentText = (initialDefaultsVersion: string | null, configuration: Schema.Json = null) =>
        decodeLaneWork({
          ...workJson(),
          activeGeneration: configuration === null ? 0 : 1,
          configuration,
          initialDefaultsVersion,
        }).pipe(
          Effect.flatMap((work) => effectiveOptions(work, scope)),
          Effect.map(({ fields }) => fields.find(({ key }) => key.kind === 'CONTENT_TEXT')?.enabled),
        );
      // A head created before the newer defaults shipped keeps building v1: Content text stays unsearched.
      expect(yield* contentText(BUSINESS_DEFAULTS_VERSION)).toBe(false);
      // A head created on the current version, or none yet, builds the current defaults.
      expect(BusinessDefaultsCatalog.currentVersion).not.toBe(BUSINESS_DEFAULTS_VERSION);
      expect(yield* contentText(BusinessDefaultsCatalog.currentVersion)).toBe(true);
      expect(yield* contentText(null)).toBe(true);
      // After an activation the revision's pin decides, whatever the head was created on.
      const activated = {
        businessDefaultsVersion: BUSINESS_DEFAULTS_VERSION,
        merchandising: { layers: [], schemaVersion: 1 },
        options: { layers: [], schemaVersion: 1 },
        revisionId: 'revision-1',
      };
      expect(yield* contentText(BusinessDefaultsCatalog.currentVersion, activated)).toBe(false);
      expect(
        yield* contentText(BUSINESS_DEFAULTS_VERSION, {
          ...activated,
          businessDefaultsVersion: BusinessDefaultsCatalog.currentVersion,
        }),
      ).toBe(true);
      // A pin this release does not know builds nothing.
      expect(Result.isFailure(yield* Effect.result(contentText('unknown-defaults')))).toBe(true);
    }),
);
