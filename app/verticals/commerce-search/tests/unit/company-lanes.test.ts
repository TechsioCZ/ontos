import { CounterpartyCoverageSliceSchema } from '@app/assortment-contracts/counterparty-discovery-coverage';
import {
  GuestCoverageBuildRequestSchema,
  GuestCoverageBuildResponseSchema,
  GuestCoverageSetIdSchema,
  GuestCoverageSliceSchema,
} from '@app/assortment-contracts/guest-discovery-coverage';
import { catalogSearchBasisStamp } from '@app/catalog-selection-contracts/catalog-search-basis';
import { CatalogSearchSourceResponseSchema } from '@app/catalog-selection-contracts/catalog-search-source';
import { CoreSearchProjectionUnavailable } from '@app/core-runtime';
import { Effect, Ref, Result, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  PROJECTION_WORK_PARSE_OPTIONS,
  RequestSearchProjectionWorkPayloadSchema,
} from '../../shared/actions/request-search-projection-work.ts';
import { laneTargets } from '../../src/projection/lane-build/build.ts';
import { decodeLaneWork } from '../../src/projection/lane-build/descriptor.ts';
import { reconcileDiscoveryLanes } from '../../src/projection/runner/reconcile.ts';
import type {
  DiscoveryReconciliationLane,
  DiscoveryReconciliationPorts,
  ReconciliationPass,
} from '../../src/projection/runner/reconcile.ts';
import type { RunnerRequest } from '../../src/projection/runner/run.ts';
import { audienceCoverage, statusRequest } from '../../src/projection/slice/coverage.ts';
import type { DiscoveryCoverageSlice } from '../../src/projection/slice/coverage.ts';

const tenantId = 'ab111111-1111-4111-8111-111111111111';
const companyA = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const companyB = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const tuple = { languageTag: 'cs', marketId: 'market-eu', storefrontAppId: 'storefront-a' } as const;
const strict = { onExcessProperty: 'error' } as const;
const guestSlice = Schema.decodeUnknownSync(GuestCoverageSliceSchema, strict)({ ...tuple, channel: 'B2C' });
const companySlice = (counterpartyId: string) =>
  Schema.decodeUnknownSync(CounterpartyCoverageSliceSchema, strict)({ ...tuple, channel: 'B2B', counterpartyId });
const sliceA = companySlice(companyA);
const sliceB = companySlice(companyB);
const sealRef = {
  digest: `v1-${'a'.repeat(64)}`,
  setId: Schema.decodeUnknownSync(GuestCoverageSetIdSchema)('ab444444-4444-4444-8444-444444444444'),
};
const buildId = 'ab555555-5555-4555-8555-555555555555';
const coverageAnswer = Schema.decodeUnknownSync(GuestCoverageBuildResponseSchema, strict);
const unavailable = new CoreSearchProjectionUnavailable({
  code: 'core_search_projection_unavailable',
  reason: 'Injected failure',
});

/** Records which audience each coverage call reached; every call answers STARTED. */
const recordingCalls = (calls: string[]) => ({
  counterparty: (request: { readonly slice?: { readonly counterpartyId: string }; readonly step: string }) =>
    Effect.sync(() => {
      calls.push(`counterparty:${request.step}:${request.slice?.counterpartyId ?? 'continued'}`);
      return coverageAnswer({ buildId, outcome: 'STARTED', sliceBasisKey: 'basis', step: 'BEGIN' });
    }),
  guest: (request: { readonly step: string }) =>
    Effect.sync(() => {
      calls.push(`guest:${request.step}`);
      return coverageAnswer({ buildId, outcome: 'STARTED', sliceBasisKey: 'basis', step: 'BEGIN' });
    }),
});

it.effect('a lane reaches only the coverage build of its own audience, its continuations included', () =>
  Effect.gen(function* routesByAudience() {
    const calls: string[] = [];
    const guest = audienceCoverage(recordingCalls(calls), guestSlice);
    const company = audienceCoverage(recordingCalls(calls), sliceA);
    const seal = yield* Schema.decodeUnknownEffect(GuestCoverageBuildRequestSchema)({
      buildId,
      catalogBasis: 'catalog-1',
      pageCount: 1,
      step: 'SEAL',
    });
    yield* guest(statusRequest(guestSlice, sealRef));
    yield* company(statusRequest(sliceA, sealRef));
    yield* company(seal);
    yield* guest(seal);
    expect(calls).toEqual([
      'guest:STATUS',
      `counterparty:STATUS:${companyA}`,
      'counterparty:SEAL:continued',
      'guest:SEAL',
    ]);
  }),
);

it.effect('a request naming another audience never leaves Search', () =>
  Effect.gen(function* refusesOtherAudiences() {
    const calls: string[] = [];
    const company = audienceCoverage(recordingCalls(calls), sliceA);
    const guest = audienceCoverage(recordingCalls(calls), guestSlice);
    for (const refused of [
      company(statusRequest(sliceB, sealRef)),
      company(statusRequest(guestSlice, sealRef)),
      guest(statusRequest(sliceA, sealRef)),
    ]) {
      expect(Result.isFailure(yield* Effect.result(refused))).toBe(true);
    }
    expect(calls).toEqual([]);
  }),
);

const sliceRow = (sliceId: string, counterpartyId: string | null) => ({
  ...tuple,
  channel: counterpartyId === null ? 'B2C' : 'B2B',
  counterpartyId,
  lanes: [],
  servingLaneId: null,
  sliceId,
  state: 'PLANNED',
  storefrontApplicationId: null,
});
const decodeWork = (row: ReturnType<typeof sliceRow>) =>
  Effect.result(
    decodeLaneWork({
      activeGeneration: 0,
      configuration: null,
      initialDefaultsVersion: 'ontos-commerce-search-defaults-v1',
      slices: [row],
    }),
  );
const guestSliceId = '00000000-0000-4000-8000-000000000001';
const companySliceA = '00000000-0000-4000-8000-0000000000ca';
const companySliceB = '00000000-0000-4000-8000-0000000000cb';
const rebuildRequest = Schema.decodeUnknownSync(RequestSearchProjectionWorkPayloadSchema)(
  { ...tuple, kind: 'REBUILD' },
  PROJECTION_WORK_PARSE_OPTIONS,
);
const rebuildId = '6b3cd2ad-0750-4b67-8494-c819fcc1d402';
/** An Action REBUILD names only its tuple. */
const tupleRebuild: RunnerRequest = { request: rebuildRequest, requestId: rebuildId };
/** A lane REBUILD the runner queued names its exact slice. */
const laneRebuild = (sliceId: string): RunnerRequest => ({ request: rebuildRequest, requestId: rebuildId, sliceId });

it.effect('a rebuild of one company index rebuilds only that slice; an Action rebuild of the tuple covers all', () =>
  Effect.gen(function* rebuildsOneCompany() {
    const work = yield* decodeLaneWork({
      activeGeneration: 0,
      configuration: null,
      initialDefaultsVersion: 'ontos-commerce-search-defaults-v1',
      slices: [sliceRow(guestSliceId, null), sliceRow(companySliceA, companyA), sliceRow(companySliceB, companyB)],
    });
    const rebuilt = (requests: readonly RunnerRequest[]) =>
      laneTargets(work, requests).flatMap(({ rebuild: forced, sliceId }) => (forced ? [sliceId] : []));
    expect(rebuilt([laneRebuild(companySliceA)])).toEqual([companySliceA]);
    expect(rebuilt([tupleRebuild])).toEqual([guestSliceId, companySliceA, companySliceB]);
  }),
);

it.effect('the lane work refuses a company slice without its company or a Guest slice naming one', () =>
  Effect.gen(function* strictWork() {
    expect(Result.isSuccess(yield* decodeWork(sliceRow(companySliceA, companyA)))).toBe(true);
    expect(
      Result.isFailure(yield* decodeWork({ ...sliceRow(companySliceA, companyA), counterpartyId: 'nobody' })),
    ).toBe(true);
  }),
);

const basis = {
  incarnation: 'ab333333-3333-4333-8333-333333333333',
  inventoryEpoch: '1',
  locale: tuple.languageTag,
  schemaVersion: '1',
  sourceEpoch: '1',
  tenantId,
} as const;
const sliceBasisKey = `v1:${'b'.repeat(64)}`;
const seal = {
  catalogBasis: catalogSearchBasisStamp(basis),
  classificationBasis: 'classification-1',
  ...sealRef,
  policyEpoch: 'policy-1',
  sliceBasisKey,
  validFrom: '1970-01-01T00:00:00.000Z',
  validUntil: '2099-01-01T00:00:00.000Z',
};
const laneA = '00000000-0000-4000-8000-00000000a00a';
const laneB = '00000000-0000-4000-8000-00000000b00b';
const reconciledLane = (laneId: string, slice: DiscoveryCoverageSlice): DiscoveryReconciliationLane => ({
  catalogBasis: basis,
  coverage: statusRequest(slice, sealRef),
  evidenceKey: `1:1:${laneId.slice(-1)}`,
  laneId,
  slice,
  sliceBasisKey,
  validUntilMs: 4_000_000_000_000,
});

it.effect('a company seal that no longer verifies rebuilds that company index and leaves the other untouched', () =>
  Effect.gen(function* rebuildsTheStaleCompany() {
    const pass = yield* Ref.make<ReconciliationPass>({
      enrolledExpiries: [],
      nextPassMs: 0,
      noticeGeneration: '0',
      remaining: [],
      requestIds: [],
    });
    const rebuilt: string[] = [];
    const basisReads: string[] = [];
    let maintained = 0;
    const ports: DiscoveryReconciliationPorts = {
      maintainSlices: Effect.sync(() => {
        maintained += 1;
      }),
      owners: {
        catalog: () =>
          Effect.succeed(
            Schema.decodeUnknownSync(
              CatalogSearchSourceResponseSchema,
              strict,
            )({
              _tag: 'PAGE',
              basis,
              interval: { _tag: 'ROOT' },
              position: { _tag: 'SUFFIX_EXHAUSTED' },
              rows: [],
            }),
          ),
        coverage: (request) =>
          Effect.succeed(
            request.slice.channel === 'B2B' && request.slice.counterpartyId === companyA
              ? coverageAnswer({ outcome: 'STALE', step: 'STATUS' })
              : coverageAnswer({ outcome: 'CURRENT', seal, step: 'STATUS' }),
          ),
        sliceBasis: (slice) =>
          Effect.sync(() => {
            basisReads.push(slice.channel);
            return { basis: { basisKey: sliceBasisKey }, outcome: 'ELIGIBLE_PROJECTION_BASIS' as const };
          }),
      },
      readDigests: () => Effect.succeed([]),
      readSchedule: () =>
        Ref.get(pass).pipe(
          Effect.map((current) => ({
            lanes: [reconciledLane(laneA, sliceA), reconciledLane(laneB, sliceB)],
            noticeGeneration: '0',
            pass: current,
          })),
        ),
      requestRebuild: (lane) => Effect.sync(() => rebuilt.push(lane.laneId)),
      writePass: (checkpoint) => Ref.set(pass, checkpoint).pipe(Effect.as({ noticeGeneration: '0' })),
    };
    const result = yield* reconcileDiscoveryLanes({ deadlineMs: 1_000_000, requests: [] }, ports);
    expect(result.pending).toBe(false);
    expect(rebuilt).toEqual([laneA]);
    // Each company lane is stamped by the B2B basis of its tuple, never the Guest basis.
    expect(new Set(basisReads)).toEqual(new Set(['B2B']));
    // The periodic pass also re-decides which companies have an index.
    expect(maintained).toBe(1);
    yield* reconcileDiscoveryLanes({ deadlineMs: 1_000_000, requests: [] }, ports);
    expect(maintained).toBe(1);
  }),
);

it.effect('an unavailable company owner leaves a company lane as it is: no rebuild is proven', () =>
  Effect.gen(function* offline() {
    const pass = yield* Ref.make<ReconciliationPass>({
      enrolledExpiries: [],
      nextPassMs: 0,
      noticeGeneration: '0',
      remaining: [],
      requestIds: [],
    });
    const rebuilt: string[] = [];
    const ports: DiscoveryReconciliationPorts = {
      maintainSlices: Effect.void,
      owners: {
        catalog: () => Effect.fail(unavailable),
        coverage: () => Effect.fail(unavailable),
        sliceBasis: () => Effect.fail(unavailable),
      },
      readDigests: () => Effect.succeed([]),
      readSchedule: () =>
        Ref.get(pass).pipe(
          Effect.map((current) => ({ lanes: [reconciledLane(laneA, sliceA)], noticeGeneration: '0', pass: current })),
        ),
      requestRebuild: (lane) => Effect.sync(() => rebuilt.push(lane.laneId)),
      writePass: (checkpoint) => Ref.set(pass, checkpoint).pipe(Effect.as({ noticeGeneration: '0' })),
    };
    expect((yield* reconcileDiscoveryLanes({ deadlineMs: 1_000_000, requests: [] }, ports)).pending).toBe(true);
    expect(rebuilt).toEqual([]);
  }),
);
