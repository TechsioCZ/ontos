import {
  GuestCoverageBuildResponseSchema,
  GuestCoverageBuildRequestSchema,
  GuestCoverageSliceSchema,
} from '@app/assortment-contracts/guest-discovery-coverage';
import {
  CATALOG_SEARCH_REF_LIMIT,
  catalogSearchBasisStamp,
} from '@app/catalog-selection-contracts/catalog-search-basis';
import { CatalogSearchSourceResponseSchema } from '@app/catalog-selection-contracts/catalog-search-source';
import { GuestDiscoverySliceBasisOutcomeSchema } from '@app/commerce-customer-context-contracts/guest-projection-basis';
import {
  CoreSearchProjectionStore,
  CoreSearchProjectionUnavailable,
  makeInMemoryCoreSearchProjectionStore,
} from '@app/core-runtime';
import type { CoreSearchProjectionRegistration } from '@app/core-runtime';
import { LexicalScopeSchema } from '@app/core-runtime/search/lexical/contracts';
import {
  CoreSearchStructuredProfileSchema,
  coreSearchStableJson,
  coreSearchStructuredProfileFingerprint,
} from '@app/core-runtime/search/structured/contracts';
import { makeInMemoryCoreSearchCatchUp } from '@app/core-runtime/testing/search-catch-up-in-memory';
import { attestOutboxWorkerHandlerContext } from '@app/core-runtime/testing/outbox';
import { Clock, Deferred, Effect, Fiber, Option, Predicate, Ref, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import { PROJECTION_RECONCILIATION_INTERVAL_MS } from '../../src/configuration/lifecycle/status.ts';
import type { DiscoveryPageReceipt } from '../../src/projection/run/checkpoint.ts';
import { resumeDiscoveryRun } from '../../src/projection/run/rebuild.ts';
import type { ClaimedDiscoveryRun, DiscoveryRebuildPorts } from '../../src/projection/run/rebuild.ts';
import type {
  DiscoveryActivationEvidence,
  DiscoveryActivationRunEvidence,
} from '../../src/projection/run/registration.ts';
import {
  discoveryProjectionRegistration,
  discoveryProjectionUnit,
  discoveryProjectionWorker,
} from '../../src/projection/run/registration.ts';
import { makeRunState } from '../../src/projection/run/run-state.ts';
import { reconcileDiscoveryLanes } from '../../src/projection/runner/reconcile.ts';
import type { DiscoveryReconciliationPorts, ReconciliationPass } from '../../src/projection/runner/reconcile.ts';
import { recoverDiscoveryScope } from '../../src/projection/runner/recovery.ts';
import type { DiscoveryRecoveryPorts } from '../../src/projection/runner/recovery.ts';
import { retireDiscoveryLanes } from '../../src/projection/runner/retirement.ts';
import type { DiscoveryRetirementLane, DiscoveryRetirementPorts } from '../../src/projection/runner/retirement.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const tenantId = 'ab111111-1111-4111-8111-111111111111';
const seller = 'ab222222-2222-4222-8222-222222222222';
const storefrontApplicationId = '00000000-0000-4000-8000-000000000000';
const laneId = 'ab333333-3333-4333-8333-333333333333';
const sealId = 'ab444444-4444-4444-8444-444444444444';
const productRef = {
  moduleId: 'commerce.catalog',
  resourceId: sealId,
  resourceType: 'commerce.catalog.product',
  tenantId,
} as const;
const slice = { channel: 'B2C', languageTag: 'cs', marketId: 'market-eu', storefrontAppId: 'storefront-a' } as const;
const basis = {
  incarnation: laneId,
  inventoryEpoch: '1',
  locale: slice.languageTag,
  schemaVersion: '1',
  sourceEpoch: '1',
  tenantId,
} as const;
const sliceBasisKey = `v1:${'a'.repeat(64)}`;
const seal = {
  catalogBasis: catalogSearchBasisStamp(basis),
  classificationBasis: 'classification-1',
  digest: `v1-${'a'.repeat(64)}`,
  policyEpoch: 'policy-1',
  setId: sealId,
  sliceBasisKey,
  validFrom: '1970-01-01T00:00:00.000Z',
  validUntil: '2099-01-01T00:00:00.000Z',
};
const strict = { onExcessProperty: 'error' } as const;
const catalogAnswer = Schema.decodeUnknownSync(CatalogSearchSourceResponseSchema, strict);
const coverageAnswer = Schema.decodeUnknownSync(GuestCoverageBuildResponseSchema, strict);
const sliceAnswer = Schema.decodeUnknownSync(GuestDiscoverySliceBasisOutcomeSchema, strict);
const status = 'STATUS';
const firstPass = 10_000;
const deadlineMs = 100_000;
const failure = new CoreSearchProjectionUnavailable({
  code: 'core_search_projection_unavailable',
  reason: 'Injected failure',
});
const emptyFamily = { digest: 'a'.repeat(64), state: 'ESTABLISHED_EMPTY' } as const;
const sourceDigest = 'b'.repeat(64);
const candidate = {
  _tag: 'CANDIDATE',
  brand: { kind: 'UNKNOWN' },
  categories: { ancestors: [], direct: [] },
  docDigest: sourceDigest,
  lifecycle: 'ACTIVE',
  locale: basis.locale,
  productRef,
  productValues: [],
  title: { locale: basis.locale, revision: 1, text: 'Lamp', uses: ['DISPLAY', 'MATCH'] },
  validUntil: { kind: 'UNBOUNDED' },
  variants: [],
  vector: {
    attributes: emptyFamily,
    brand: emptyFamily,
    classification: emptyFamily,
    codes: emptyFamily,
    localized: { revision: 1, state: 'PRESENT' },
    measurementUnits: emptyFamily,
    members: emptyFamily,
    packages: emptyFamily,
    product: 1,
    publicFields: emptyFamily,
  },
};

const candidateHead = {
  _tag: 'CANDIDATE_PART',
  docDigest: sourceDigest,
  part: 0,
  parts: 2,
  productRef,
  text: '{',
};

const reconcileFixture = Effect.fnUntraced(function* fixture(
  kind: 'clean' | 'coverage' | 'digest' | 'slice' | 'offline' | 'unverifiable',
  row: typeof candidate | typeof candidateHead = candidate,
) {
  const pass = yield* Ref.make<ReconciliationPass>({
    enrolledExpiries: [],
    nextPassMs: firstPass,
    noticeGeneration: '0',
    remaining: [],
    requestIds: [],
  });
  const notices = yield* Ref.make(0);
  const dueAt = yield* Ref.make<number | null>(null);
  const calls = yield* Ref.make<readonly string[]>([]);
  const record = (call: string) => Ref.update(calls, (values) => [...values, call]);
  const coverage = yield* Schema.decodeUnknownEffect(
    GuestCoverageBuildRequestSchema,
    strict,
  )({
    seal: { digest: seal.digest, setId: seal.setId },
    slice,
    step: status,
  });
  if (coverage.step !== status) {
    return yield* failure;
  }
  const lane = {
    catalogBasis: basis,
    coverage,
    evidenceKey: sealId,
    laneId,
    slice,
    sliceBasisKey,
    validUntilMs: 20_000,
  };
  const ports: DiscoveryReconciliationPorts = {
    maintainSlices: Effect.void,
    owners: {
      catalog: (request) => {
        if (Predicate.isTagged(request, 'BY_REFS')) {
          return record('refs').pipe(Effect.map(() => catalogAnswer({ _tag: 'REFS', basis, rows: [row] })));
        }
        if (Predicate.isTagged(request, 'PARTS_FROM')) {
          return Effect.die('Digest reconciliation must not fetch candidate text');
        }
        return Effect.sync(() =>
          catalogAnswer({
            _tag: 'PAGE',
            basis,
            interval: { _tag: 'ROOT' },
            position: { _tag: 'SUFFIX_EXHAUSTED' },
            rows: [],
          }),
        );
      },
      coverage: () =>
        record('coverage').pipe(
          Effect.map(() => {
            if (kind === 'coverage' || kind === 'unverifiable') {
              return coverageAnswer({ outcome: kind === 'coverage' ? 'STALE' : 'UNVERIFIABLE', step: status });
            }
            return coverageAnswer({ outcome: 'CURRENT', seal, step: status });
          }),
        ),
      sliceBasis: () =>
        record('slice').pipe(
          Effect.map(() =>
            sliceAnswer(
              kind === 'offline'
                ? { outcome: 'UNAVAILABLE', retryable: true }
                : {
                    basis: {
                      basisKey: kind === 'slice' ? `v1:${'c'.repeat(64)}` : sliceBasisKey,
                      interval: {},
                      revisions: {
                        marketAssociationId: 'association',
                        marketAssociationRevision: 1,
                        marketDefinitionRevisionId: 'definition',
                        registryOwnerRevision: 'registry',
                      },
                      storefrontApplicationId,
                      tuple: { ...slice, sellingLegalEntityId: seller, tenantId },
                    },
                    outcome: 'ELIGIBLE_PROJECTION_BASIS',
                  },
            ),
          ),
        ),
    },
    readDigests: () =>
      Effect.succeed([{ docDigest: kind === 'digest' ? 'd'.repeat(64) : sourceDigest, ref: productRef }]),
    readSchedule: () =>
      Effect.all([Ref.get(pass), Ref.get(notices)]).pipe(
        Effect.map(([current, generation]) => ({ lanes: [lane], noticeGeneration: String(generation), pass: current })),
      ),
    requestRebuild: () => record('rebuild'),
    // The store stamps the observed generation and postpones the due time only while it is still current.
    writePass: (checkpoint, dueAtMs) =>
      Ref.get(notices).pipe(
        Effect.flatMap((generation) => {
          const current = String(generation) === checkpoint.noticeGeneration;
          return Ref.set(pass, checkpoint).pipe(
            Effect.andThen(
              Ref.update(dueAt, (stored) => (current || stored === null ? dueAtMs : Math.min(stored, dueAtMs))),
            ),
            Effect.as({ noticeGeneration: String(generation) }),
          );
        }),
      ),
  };
  // Notice intake: one more generation and the due time latched at now, as note_runner_wake stores them.
  const notice = Clock.currentTimeMillis.pipe(
    Effect.flatMap((now) =>
      Ref.update(notices, (count) => count + 1).pipe(
        Effect.andThen(Ref.update(dueAt, (stored) => (stored === null ? now : Math.min(stored, now)))),
      ),
    ),
  );
  return { calls, dueAt, lane, notice, pass, ports };
});

it.effect('keeps the fixed schedule on idle wakes and runs early on explicit reconcile', () =>
  Effect.gen(function* verify() {
    yield* TestClock.setTime(1000);
    const { calls, pass, ports } = yield* reconcileFixture('clean');
    const idle = reconcileDiscoveryLanes({ deadlineMs, requests: [] }, ports);
    expect(yield* idle).toEqual({ pending: false, wakeAtMs: firstPass });
    yield* TestClock.adjust(1000);
    expect(yield* idle).toEqual({ pending: false, wakeAtMs: firstPass });
    expect(yield* Ref.get(calls)).toEqual([]);
    const request = { ...slice, kind: 'RECONCILE' } as const;
    expect(yield* reconcileDiscoveryLanes({ deadlineMs, requests: [{ request, requestId: laneId }] }, ports)).toEqual({
      pending: false,
      wakeAtMs: firstPass,
    });
    expect((yield* Ref.get(pass)).nextPassMs).toBe(firstPass);
    expect((yield* Ref.get(calls)).toSorted()).toEqual(['coverage', 'refs', 'slice']);
  }),
);

it.effect('re-checks a lane after a notice accepted during an overdue pass without waiting for the interval', () =>
  Effect.gen(function* verify() {
    yield* TestClock.setTime(firstPass);
    const { calls, dueAt, lane, notice, pass, ports } = yield* reconcileFixture('clean');
    const noticed = yield* Ref.make(false);
    const noticing: DiscoveryReconciliationPorts = {
      ...ports,
      owners: {
        ...ports.owners,
        // The owner change lands while the overdue pass already checks the lane.
        coverage: (request) =>
          Ref.getAndSet(noticed, true).pipe(
            Effect.flatMap((done) => (done ? Effect.void : notice)),
            Effect.andThen(ports.owners.coverage(request)),
          ),
      },
    };
    const turn = { deadlineMs, requests: [] };
    // The seal end is the earliest applicable end, well before the next periodic pass.
    const sealEnd = lane.validUntilMs;
    expect(sealEnd).toBeLessThan(firstPass + PROJECTION_RECONCILIATION_INTERVAL_MS);
    expect(yield* reconcileDiscoveryLanes(turn, noticing)).toEqual({ pending: true, wakeAtMs: firstPass });
    expect((yield* Ref.get(pass)).noticeGeneration).toBe('0');
    expect(yield* Ref.get(dueAt)).toBe(firstPass);
    expect((yield* Ref.get(calls)).toSorted()).toEqual(['coverage', 'refs', 'slice']);
    yield* TestClock.adjust(1000);
    expect(yield* reconcileDiscoveryLanes(turn, noticing)).toEqual({ pending: false, wakeAtMs: sealEnd });
    expect((yield* Ref.get(calls)).toSorted()).toEqual(['coverage', 'coverage', 'refs', 'refs', 'slice', 'slice']);
    expect((yield* Ref.get(pass)).noticeGeneration).toBe('1');
    expect(yield* Ref.get(dueAt)).toBe(sealEnd);
    yield* TestClock.adjust(1000);
    expect(yield* reconcileDiscoveryLanes(turn, noticing)).toEqual({ pending: false, wakeAtMs: sealEnd });
    expect(yield* Ref.get(calls)).toHaveLength(6);
  }),
);

it.effect('wakes at a local release edge before the seal and the next pass and renews with unchanged stamps', () =>
  Effect.gen(function* verify() {
    const minute = 60_000;
    const opening = 600 * minute;
    const edge = opening + minute;
    const noon = 720 * minute;
    const nextPass = opening + 15 * minute;
    yield* TestClock.setTime(opening);
    const { calls, lane, pass, ports } = yield* reconcileFixture('clean');
    yield* Ref.update(pass, (current) => ({ ...current, nextPassMs: nextPass }));
    const merchandised: DiscoveryReconciliationPorts = {
      ...ports,
      readSchedule: () =>
        ports
          .readSchedule()
          .pipe(
            Effect.map((state) => ({ ...state, lanes: [{ ...lane, releaseDeadlineMs: edge, validUntilMs: noon }] })),
          ),
    };
    const turn = { deadlineMs: noon, requests: [] };
    expect(yield* reconcileDiscoveryLanes(turn, merchandised)).toEqual({ pending: false, wakeAtMs: edge });
    expect(yield* Ref.get(calls)).toEqual([]);
    yield* TestClock.setTime(edge);
    expect(yield* reconcileDiscoveryLanes(turn, merchandised)).toEqual({ pending: false, wakeAtMs: nextPass });
    expect(yield* Ref.get(calls)).toEqual(['rebuild']);
    expect((yield* Ref.get(pass)).enrolledExpiries).toEqual([{ edge: 'RELEASE', endMs: edge, laneId }]);
    yield* TestClock.adjust(minute);
    expect(yield* reconcileDiscoveryLanes(turn, merchandised)).toEqual({ pending: false, wakeAtMs: nextPass });
    expect(yield* Ref.get(calls)).toEqual(['rebuild']);
  }),
);

const checkDrift = Effect.fnUntraced(function* verify(kind: 'coverage' | 'unverifiable' | 'slice' | 'digest') {
  yield* TestClock.setTime(firstPass);
  const { calls, ports } = yield* reconcileFixture(kind);
  expect((yield* reconcileDiscoveryLanes({ deadlineMs, requests: [] }, ports)).pending).toBe(false);
  const observed = yield* Ref.get(calls);
  expect(observed.filter((call) => call === 'rebuild')).toEqual(['rebuild']);
  if (kind === 'digest') {
    expect(observed).toContain('refs');
  } else {
    expect(observed).toContain(kind === 'slice' ? 'slice' : 'coverage');
  }
});

// `digest`: on an unchanged Catalog basis, a served document whose source digest differs from Catalog's is drift that
// the periodic pass alone turns into a rebuild. A release that changes Catalog's document digest (such as the
// per-Product classification digest) relies on exactly this to rebuild every lane once without a format change.
it.effect('requests rebuild for independent coverage, slice and equal-stamp document drift without any events', () =>
  Effect.forEach(['coverage', 'unverifiable', 'slice', 'digest'] as const, checkDrift, {
    concurrency: 1,
    discard: true,
  }),
);

it.effect('compares the first part digest without fetching the remaining candidate text', () =>
  Effect.gen(function* verify() {
    yield* TestClock.setTime(firstPass);
    for (const kind of ['clean', 'digest'] as const) {
      const { calls, ports } = yield* reconcileFixture(kind, candidateHead);
      expect((yield* reconcileDiscoveryLanes({ deadlineMs, requests: [] }, ports)).pending).toBe(false);
      const observed = yield* Ref.get(calls);
      expect(observed.filter((call) => call === 'refs' || call === 'rebuild')).toEqual(
        kind === 'clean' ? ['refs'] : ['refs', 'rebuild'],
      );
    }
  }),
);

it.effect('retries both a failed owner effect and an unavailable slice without requesting rebuild', () =>
  Effect.gen(function* verify() {
    yield* TestClock.setTime(firstPass);
    const { calls, ports } = yield* reconcileFixture('clean');
    const offline = yield* reconcileFixture('offline');
    const turn = { deadlineMs, requests: [] };
    expect(
      (yield* reconcileDiscoveryLanes(turn, {
        ...ports,
        owners: { ...ports.owners, catalog: () => Effect.fail(failure) },
      })).pending,
    ).toBe(true);
    expect(
      (yield* reconcileDiscoveryLanes(turn, {
        ...ports,
        owners: { ...ports.owners, sliceBasis: offline.ports.owners.sliceBasis },
      })).pending,
    ).toBe(true);
    expect(yield* Ref.get(calls)).not.toContain('rebuild');
    expect((yield* reconcileDiscoveryLanes(turn, ports)).pending).toBe(false);
    expect(yield* Ref.get(calls)).not.toContain('rebuild');
  }),
);

it.effect('retains invalidating STATUS evidence despite other owners being unavailable', () =>
  Effect.forEach(
    ['coverage', 'unverifiable'] as const,
    (kind) =>
      Effect.gen(function* verify() {
        yield* TestClock.setTime(firstPass);
        const { calls, ports } = yield* reconcileFixture(kind);
        const clean = yield* reconcileFixture('clean');
        const offline = yield* reconcileFixture('offline');
        const turn = { deadlineMs, requests: [] };
        const unavailable = {
          ...ports,
          owners: { ...ports.owners, catalog: () => Effect.never, sliceBasis: offline.ports.owners.sliceBasis },
        };
        expect(
          (yield* reconcileDiscoveryLanes(turn, {
            ...unavailable,
            requestRebuild: () => Effect.fail(failure),
          })).pending,
        ).toBe(true);
        expect((yield* reconcileDiscoveryLanes(turn, { ...ports, owners: clean.ports.owners })).pending).toBe(false);
        expect((yield* Ref.get(calls)).toSorted()).toEqual(['coverage', 'rebuild']);
        expect(yield* Ref.get(clean.calls)).toEqual([]);
      }),
    { concurrency: 1, discard: true },
  ),
);

it.effect('requests rebuild for matched Catalog drift at ROOT or BY_REFS without consulting patchable history', () =>
  Effect.forEach(
    ['ROOT', 'BY_REFS'] as const,
    (driftAt) =>
      Effect.gen(function* verify() {
        yield* TestClock.setTime(firstPass);
        const { calls, ports } = yield* reconcileFixture('clean');
        const currentBasis = { ...basis, sourceEpoch: '2' };
        const catalog: DiscoveryReconciliationPorts['owners']['catalog'] = (query) => {
          if (Predicate.isTagged(query, 'IMPACT_SINCE')) {
            return Ref.update(calls, (values) => [...values, 'impact']).pipe(
              Effect.as(
                catalogAnswer({
                  _tag: 'IMPACTS',
                  afterImpactSeq: '0',
                  basis: currentBasis,
                  impacts: [{ _tag: 'PRODUCT', impactSeq: '1', productRef, sourceEpoch: currentBasis.sourceEpoch }],
                  position: { _tag: 'WATERMARK_REACHED' },
                  throughImpactSeq: '1',
                }),
              ),
            );
          }
          if (!Predicate.isTagged(query, driftAt)) {
            return ports.owners.catalog(query);
          }
          return Effect.succeed(
            catalogAnswer(
              driftAt === 'ROOT'
                ? {
                    _tag: 'PAGE',
                    basis: currentBasis,
                    interval: { _tag: 'ROOT' },
                    position: { _tag: 'SUFFIX_EXHAUSTED' },
                    rows: [],
                  }
                : { _tag: 'REFS', basis: currentBasis, rows: [candidate] },
            ),
          );
        };
        expect(
          (yield* reconcileDiscoveryLanes(
            { deadlineMs, requests: [] },
            {
              ...ports,
              owners: { ...ports.owners, catalog },
            },
          )).pending,
        ).toBe(false);
        expect((yield* Ref.get(calls)).filter((call) => call === 'rebuild')).toEqual(['rebuild']);
      }),
    { concurrency: 1, discard: true },
  ),
);

it.effect('does not re-run a pass for an expiry it already handled', () =>
  Effect.gen(function* verify() {
    yield* TestClock.setTime(30_000);
    const { calls, ports } = yield* reconcileFixture('coverage');
    const turn = reconcileDiscoveryLanes({ deadlineMs, requests: [] }, ports);
    const wakeAtMs = 30_000 + PROJECTION_RECONCILIATION_INTERVAL_MS;
    expect(yield* turn).toEqual({ pending: false, wakeAtMs });
    yield* TestClock.adjust(1000);
    expect(yield* turn).toEqual({ pending: false, wakeAtMs });
    expect((yield* Ref.get(calls)).toSorted()).toEqual(['coverage', 'rebuild']);
  }),
);

it.effect('checkpoints completed lanes and reaches the last lane on bounded turns', () =>
  Effect.gen(function* verify() {
    yield* TestClock.setTime(firstPass);
    const { lane, ports } = yield* reconcileFixture('coverage');
    const laneIds = ['first', 'second', 'last'];
    const checked = yield* Ref.make<readonly string[]>([]);
    const bounded: DiscoveryReconciliationPorts = {
      ...ports,
      readSchedule: () =>
        ports
          .readSchedule()
          .pipe(Effect.map((state) => ({ ...state, lanes: laneIds.map((id) => ({ ...lane, laneId: id })) }))),
      requestRebuild: ({ laneId: id }) =>
        Ref.update(checked, (ids) => [...ids, id]).pipe(Effect.andThen(TestClock.adjust(1))),
    };
    expect((yield* reconcileDiscoveryLanes({ deadlineMs: firstPass + 2, requests: [] }, bounded)).pending).toBe(true);
    expect(yield* Ref.get(checked)).toEqual(laneIds.slice(0, 2));
    expect((yield* reconcileDiscoveryLanes({ deadlineMs: firstPass + 3, requests: [] }, bounded)).pending).toBe(false);
    expect(yield* Ref.get(checked)).toEqual(laneIds);
  }),
);

const checkNewWork = Effect.fnUntraced(function* verify(trigger: 'expiry' | 'interval' | 'request') {
  yield* TestClock.setTime(firstPass);
  const { calls, lane, ports } = yield* reconcileFixture('clean');
  const stale = yield* reconcileFixture('coverage');
  const offline = yield* reconcileFixture('offline');
  const changed = yield* Ref.make(false);
  const stalled = yield* Deferred.make<boolean>();
  const stall = yield* Ref.make(false);
  const otherMarket = 'market-other';
  const { validUntilMs, ...unbounded } = lane;
  const first = trigger === 'expiry' ? lane : unbounded;
  const otherSlice = { ...lane.slice, marketId: otherMarket };
  const second = {
    ...unbounded,
    coverage: { ...lane.coverage, slice: otherSlice },
    laneId: 'offline',
    slice: otherSlice,
  };
  const bounded: DiscoveryReconciliationPorts = {
    ...ports,
    owners: {
      ...ports.owners,
      coverage: (request) =>
        Ref.get(changed).pipe(
          Effect.flatMap((drift) =>
            drift && request.step === status && request.slice.marketId !== otherMarket
              ? Effect.yieldNow.pipe(Effect.andThen(stale.ports.owners.coverage(request)))
              : ports.owners.coverage(request),
          ),
        ),
      sliceBasis: (request) =>
        request.marketId === otherMarket
          ? Ref.get(stall).pipe(
              Effect.flatMap((hang) =>
                hang
                  ? Deferred.succeed(stalled, true).pipe(Effect.andThen(Effect.never))
                  : offline.ports.owners.sliceBasis(request).pipe(Effect.tap(() => TestClock.adjust(1))),
              ),
            )
          : ports.owners.sliceBasis(request),
    },
    readSchedule: () => ports.readSchedule().pipe(Effect.map((state) => ({ ...state, lanes: [first, second] }))),
    requestRebuild: (target) =>
      ports.requestRebuild(target).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            expect(target.laneId).toBe(laneId);
          }),
        ),
      ),
  };
  expect((yield* reconcileDiscoveryLanes({ deadlineMs, requests: [] }, bounded)).pending).toBe(true);
  expect((yield* Ref.get(calls)).toSorted()).toEqual(['coverage', 'coverage', 'refs', 'slice']);
  yield* Ref.set(changed, true);
  const interval = firstPass + PROJECTION_RECONCILIATION_INTERVAL_MS;
  let now = firstPass + 10;
  if (trigger === 'expiry') {
    now = validUntilMs;
  } else if (trigger === 'interval') {
    now = interval;
  }
  yield* TestClock.setTime(now);
  const requests =
    trigger === 'request' ? [{ request: { ...slice, kind: 'RECONCILE' } as const, requestId: sealId }] : [];
  yield* Ref.set(stall, true);
  const interrupted = yield* reconcileDiscoveryLanes({ deadlineMs: now + 1, requests }, bounded).pipe(Effect.forkChild);
  yield* Deferred.await(stalled);
  yield* Fiber.interrupt(interrupted);
  expect(yield* Ref.get(calls)).not.toContain('rebuild');
  yield* Ref.set(stall, false);
  expect((yield* reconcileDiscoveryLanes({ deadlineMs: now + 2, requests }, bounded)).pending).toBe(true);
  expect((yield* Ref.get(calls)).filter((call) => call === 'rebuild')).toEqual(['rebuild']);
  expect((yield* Ref.get(calls)).filter((call) => call === 'slice')).toEqual(['slice', 'slice']);
  expect((yield* reconcileDiscoveryLanes({ deadlineMs: now + 4, requests }, bounded)).pending).toBe(true);
  expect((yield* Ref.get(calls)).filter((call) => call === 'rebuild')).toEqual(['rebuild']);
  expect((yield* Ref.get(calls)).filter((call) => call === 'slice')).toEqual(['slice', 'slice']);
  expect(yield* Ref.get(stale.calls)).toEqual(['coverage']);
  const recovered = { ...bounded, owners: { ...ports.owners } };
  expect((yield* reconcileDiscoveryLanes({ deadlineMs: now + 5, requests }, recovered)).pending).toBe(false);
});

it.effect('checks fresh expiry, interval and explicit work while another lane remains unavailable', () =>
  Effect.forEach(['expiry', 'interval', 'request'] as const, checkNewWork, { concurrency: 1, discard: true }),
);

const increment = (count: number) => count + 1;

const checkRedelivery = Effect.fnUntraced(function* verify(
  trigger: 'redelivery' | 'same-tuple' | 'other-tuple' | 'interval' | 'wire-outage',
) {
  const reset = trigger === 'same-tuple';
  const otherSlice = { ...slice, marketId: 'market-other' };
  yield* TestClock.setTime(firstPass);
  const { calls, lane, pass, ports } = yield* reconcileFixture('clean');
  const refs = Array.from({ length: CATALOG_SEARCH_REF_LIMIT + 1 }, (_, index) => ({
    ...productRef,
    resourceId: `ab444444-4444-4444-8444-${String(index).padStart(12, '0')}`,
  }));
  const offsets = yield* Ref.make<readonly number[]>([]);
  const unavailable = yield* Ref.make(trigger === 'wire-outage');
  const bounded: DiscoveryReconciliationPorts = {
    ...ports,
    owners: {
      ...ports.owners,
      catalog: (request) => {
        if (!Predicate.isTagged(request, 'BY_REFS')) {
          return ports.owners.catalog(request);
        }
        return Ref.get(unavailable).pipe(
          Effect.flatMap((offline) =>
            TestClock.adjust(1).pipe(
              Effect.as(
                offline && request.productRefs[0]?.resourceId === refs.at(-1)?.resourceId
                  ? catalogAnswer({ _tag: 'UNAVAILABLE' })
                  : catalogAnswer({
                      _tag: 'REFS',
                      basis,
                      rows: request.productRefs.map((ref) => ({ ...candidate, productRef: ref })),
                    }),
              ),
            ),
          ),
        );
      },
    },
    readDigests: (target, offset, limit) => {
      const page = target.laneId === laneId ? refs.slice(offset, offset + limit) : refs.slice(0, 1);
      return Ref.update(offsets, (values) => [...values, offset]).pipe(
        Effect.as(
          page.map((ref) => ({ docDigest: trigger === 'interval' && offset > 0 ? 'd'.repeat(64) : sourceDigest, ref })),
        ),
      );
    },
    readSchedule: () =>
      ports.readSchedule().pipe(
        Effect.map((state) => ({
          ...state,
          lanes:
            trigger === 'interval' || trigger === 'wire-outage'
              ? [lane]
              : [lane, { ...lane, laneId: 'second', slice: trigger === 'other-tuple' ? otherSlice : slice }],
        })),
      ),
  };
  const request = { ...slice, kind: 'RECONCILE' } as const;
  const initial = [{ request, requestId: laneId }];
  expect((yield* reconcileDiscoveryLanes({ deadlineMs: firstPass + 1, requests: initial }, bounded)).pending).toBe(
    true,
  );
  expect(yield* Ref.get(offsets)).toEqual([0]);
  if (trigger === 'interval') {
    const now = firstPass + PROJECTION_RECONCILIATION_INTERVAL_MS;
    yield* TestClock.setTime(now);
    expect((yield* reconcileDiscoveryLanes({ deadlineMs: now + 1, requests: initial }, bounded)).pending).toBe(false);
    expect(yield* Ref.get(offsets)).toEqual([0, CATALOG_SEARCH_REF_LIMIT]);
    expect((yield* Ref.get(calls)).toSorted()).toEqual(['coverage', 'coverage', 'rebuild', 'slice', 'slice']);
    return;
  }
  if (trigger === 'wire-outage') {
    expect((yield* reconcileDiscoveryLanes({ deadlineMs: firstPass + 2, requests: initial }, bounded)).pending).toBe(
      true,
    );
    yield* Ref.set(unavailable, false);
    expect((yield* reconcileDiscoveryLanes({ deadlineMs: firstPass + 3, requests: initial }, bounded)).pending).toBe(
      false,
    );
    expect(yield* Ref.get(offsets)).toEqual([0, CATALOG_SEARCH_REF_LIMIT, CATALOG_SEARCH_REF_LIMIT]);
    expect((yield* Ref.get(calls)).toSorted()).toEqual(['coverage', 'slice']);
    return;
  }
  const secondRequest = { ...request, marketId: trigger === 'other-tuple' ? otherSlice.marketId : request.marketId };
  const requests = trigger === 'redelivery' ? initial : [...initial, { request: secondRequest, requestId: sealId }];
  expect((yield* reconcileDiscoveryLanes({ deadlineMs: firstPass + 2, requests }, bounded)).pending).toBe(true);
  expect(yield* Ref.get(offsets)).toEqual([0, 0]);
  expect((yield* reconcileDiscoveryLanes({ deadlineMs: firstPass + 3, requests }, bounded)).pending).toBe(reset);
  if (reset) {
    expect(yield* Ref.get(offsets)).toEqual([0, 0, 0]);
    expect((yield* reconcileDiscoveryLanes({ deadlineMs: firstPass + 4, requests }, bounded)).pending).toBe(false);
  }
  const saved = yield* Ref.get(pass);
  // Dispatcher acknowledgement may not have committed yet; completed IDs still must not restart.
  expect((yield* reconcileDiscoveryLanes({ deadlineMs, requests }, bounded)).pending).toBe(false);
  expect(yield* Ref.get(pass)).toBe(saved);
  expect(yield* Ref.get(offsets)).toEqual(
    reset ? [0, 0, 0, CATALOG_SEARCH_REF_LIMIT] : [0, 0, CATALOG_SEARCH_REF_LIMIT],
  );
  expect((yield* Ref.get(calls)).toSorted()).toEqual(
    reset
      ? ['coverage', 'coverage', 'coverage', 'slice', 'slice', 'slice']
      : ['coverage', 'coverage', 'slice', 'slice'],
  );
});

it.effect('resumes digest pages unless a fresh request covers the lane', () =>
  Effect.forEach(['redelivery', 'same-tuple', 'other-tuple'] as const, checkRedelivery, {
    concurrency: 1,
    discard: true,
  }),
);

it.effect('refreshes stamps across an interval without losing the unchecked digest suffix', () =>
  checkRedelivery('interval'),
);

it.effect('retries the same digest page after Catalog wire unavailability', () => checkRedelivery('wire-outage'));

it.effect('checks freshly enrolled stamps after retrying an older fenced rebuild at the deadline', () =>
  Effect.gen(function* verify() {
    yield* TestClock.setTime(firstPass);
    const stale = yield* reconcileFixture('coverage');
    const { calls, pass, ports } = yield* reconcileFixture('clean');
    const request = { ...slice, kind: 'RECONCILE' } as const;
    const first = { request, requestId: laneId };
    const requests = [first, { request, requestId: sealId }];
    const offsets = yield* Ref.make<readonly number[]>([]);
    const roots = yield* Ref.make(0);
    expect(
      (yield* reconcileDiscoveryLanes(
        { deadlineMs, requests: [first] },
        {
          ...ports,
          owners: stale.ports.owners,
          requestRebuild: () => Effect.fail(failure),
        },
      )).pending,
    ).toBe(true);
    const checking: DiscoveryReconciliationPorts = {
      ...ports,
      owners: {
        ...ports.owners,
        catalog: (query) =>
          Predicate.isTagged(query, 'ROOT')
            ? Ref.update(roots, increment).pipe(Effect.andThen(ports.owners.catalog(query)))
            : ports.owners.catalog(query),
      },
      readDigests: (lane, offset, limit) =>
        Ref.update(offsets, (values) => [...values, offset]).pipe(
          Effect.andThen(ports.readDigests(lane, offset, limit)),
        ),
    };
    expect(
      (yield* reconcileDiscoveryLanes(
        { deadlineMs: firstPass + 1, requests },
        {
          ...checking,
          requestRebuild: (lane) => ports.requestRebuild(lane).pipe(Effect.andThen(TestClock.adjust(1))),
        },
      )).pending,
    ).toBe(true);
    expect(yield* Ref.get(calls)).toEqual(['rebuild']);
    expect(yield* Ref.get(roots)).toBe(0);
    expect((yield* Ref.get(pass)).remaining).toEqual([{ laneId, offset: 0, refreshStamps: true }]);
    expect((yield* reconcileDiscoveryLanes({ deadlineMs, requests }, checking)).pending).toBe(false);
    expect(yield* Ref.get(roots)).toBe(1);
    expect(yield* Ref.get(offsets)).toEqual([0]);
    expect((yield* Ref.get(calls)).toSorted()).toEqual(['coverage', 'rebuild', 'refs', 'slice']);
    const complete = yield* Ref.get(pass);
    expect((yield* reconcileDiscoveryLanes({ deadlineMs, requests }, checking)).pending).toBe(false);
    expect(yield* Ref.get(pass)).toBe(complete);
    expect(yield* Ref.get(roots)).toBe(1);
  }),
);

const checkRestart = Effect.fnUntraced(function* verify(
  restartAt: 'ROOT' | 'BY_REFS',
  kind: 'drift' | 'offline' | 'equal' | 'tenant' | 'locale',
) {
  yield* TestClock.setTime(firstPass);
  const { calls, pass, ports } = yield* reconcileFixture('clean');
  const currentBasis =
    kind === 'equal'
      ? basis
      : {
          ...basis,
          locale: kind === 'locale' ? 'en' : basis.locale,
          sourceEpoch: '2',
          tenantId: kind === 'tenant' ? seller : tenantId,
        };
  const turn = { deadlineMs, requests: [] };
  const drift = kind === 'drift' || kind === 'offline';
  expect(
    (yield* reconcileDiscoveryLanes(turn, {
      ...ports,
      owners: {
        ...ports.owners,
        catalog: (query) =>
          Predicate.isTagged(query, restartAt)
            ? Effect.succeed(catalogAnswer({ _tag: 'RESTART', currentBasis }))
            : ports.owners.catalog(query),
        sliceBasis: kind === 'offline' ? () => Effect.fail(failure) : ports.owners.sliceBasis,
      },
    })).pending,
  ).toBe(!drift);
  expect((yield* Ref.get(calls)).filter((call) => call === 'rebuild')).toEqual(drift ? ['rebuild'] : []);
  expect(yield* Ref.get(calls)).not.toContain('refs');
  if (!drift) {
    expect((yield* Ref.get(pass)).remaining.map(({ offset }) => offset)).toEqual([0]);
    expect((yield* reconcileDiscoveryLanes(turn, ports)).pending).toBe(false);
    expect(yield* Ref.get(calls)).toContain('refs');
    expect(yield* Ref.get(calls)).not.toContain('rebuild');
  }
});

it.effect('accepts only bound Catalog RESTART drift as invalidating evidence', () =>
  Effect.forEach(
    ['ROOT', 'BY_REFS'] as const,
    (tag) =>
      Effect.forEach(['drift', 'equal', 'tenant', 'locale'] as const, (kind) => checkRestart(tag, kind), {
        discard: true,
      }),
    { discard: true },
  ),
);

it.effect('requests rebuild for bound ROOT RESTART drift despite another owner being unavailable', () =>
  checkRestart('ROOT', 'offline'),
);

const checkSplit = Effect.fnUntraced(function* verify(retryLast: boolean) {
  yield* TestClock.setTime(firstPass);
  const { calls, pass, ports } = yield* reconcileFixture('clean');
  const refs = [productRef, { ...productRef, resourceId: laneId }];
  const groups = yield* Ref.make<readonly (readonly string[])[]>([]);
  const unavailable = yield* Ref.make(retryLast);
  const slowRead = yield* Ref.make(false);
  const bounded: DiscoveryReconciliationPorts = {
    ...ports,
    owners: {
      ...ports.owners,
      catalog: (query) => {
        if (!Predicate.isTagged(query, 'BY_REFS')) {
          return ports.owners.catalog(query);
        }
        const group = query.productRefs.map(({ resourceId }) => resourceId);
        return Ref.update(groups, (values) => [...values, group]).pipe(
          Effect.andThen(TestClock.adjust(1)),
          Effect.andThen(Ref.get(unavailable)),
          Effect.map((offline) =>
            catalogAnswer(
              group.length > 1 || (offline && group[0] === laneId)
                ? { _tag: 'UNAVAILABLE' }
                : { _tag: 'REFS', basis, rows: query.productRefs.map((ref) => ({ ...candidate, productRef: ref })) },
            ),
          ),
        );
      },
    },
    readDigests: (_, offset, limit) =>
      Ref.get(slowRead).pipe(
        Effect.flatMap((slow) => (slow ? TestClock.adjust(1) : Effect.void)),
        Effect.as(
          refs.slice(offset, offset + limit).map((ref) => ({
            docDigest: sourceDigest,
            ref,
          })),
        ),
      ),
  };
  const turn = (time: number) => reconcileDiscoveryLanes({ deadlineMs: firstPass + time, requests: [] }, bounded);
  expect((yield* turn(1)).pending).toBe(true);
  const rejected = yield* Ref.get(pass);
  expect(rejected.remaining[0]).toMatchObject({ digestSplit: { endOffset: 2, limit: 1 }, offset: 0 });
  yield* Ref.set(slowRead, true);
  expect((yield* turn(2)).pending).toBe(true);
  expect(yield* Ref.get(groups)).toEqual([[sealId, laneId]]);
  expect((yield* Ref.get(pass)).remaining).toEqual(rejected.remaining);
  yield* Ref.set(slowRead, false);
  expect((yield* turn(3)).pending).toBe(true);
  expect((yield* Ref.get(pass)).remaining[0]).toMatchObject({ digestSplit: { endOffset: 2, limit: 1 }, offset: 1 });
  expect((yield* turn(4)).pending).toBe(true);
  if (retryLast) {
    expect((yield* Ref.get(pass)).remaining[0]?.offset).toBe(1);
    yield* Ref.set(unavailable, false);
    expect((yield* turn(5)).pending).toBe(true);
  }
  expect((yield* Ref.get(pass)).remaining[0]?.offset).toBe(2);
  expect((yield* Ref.get(pass)).remaining[0]?.digestSplit).toBeUndefined();
  // The Catalog call used the turn; the next turn confirms the suffix is empty.
  expect((yield* turn(6)).pending).toBe(false);
  expect(yield* Ref.get(groups)).toEqual(
    retryLast ? [[sealId, laneId], [sealId], [laneId], [laneId]] : [[sealId, laneId], [sealId], [laneId]],
  );
  expect(yield* Ref.get(calls)).not.toContain('rebuild');
});

it.effect('checkpoints split digest groups and never rereads a verified left half', () =>
  Effect.forEach([false, true], checkSplit, { discard: true }),
);

const unexpected = () => Effect.die('Unexpected runner store call');

it.effect('does not claim a recovery rebuild when the lease transaction fails to commit', () =>
  Effect.gen(function* verify() {
    const attempted = yield* Ref.make(false);
    const scope: Parameters<DiscoveryRecoveryPorts['readPendingSlices']>[0] = {
      legalEntityId: seller,
      routineInvoker: {
        invoke: (definition, args) =>
          Effect.sync(() => {
            expect(definition.name).toBe('commerce_search_recover_seller');
            expect(args).toEqual([laneId, sealId]);
          }).pipe(
            Effect.andThen(Ref.set(attempted, true)),
            Effect.andThen(
              Schema.decodeUnknownEffect(Schema.Array(definition.resultSchema))([{ recovery_epoch: '1' }]).pipe(
                Effect.orDie,
              ),
            ),
          ),
      },
      tenantId,
    };
    const store = {
      acknowledge: unexpected,
      claimLease: unexpected,
      readRequests: unexpected,
      release: unexpected,
      rotateEnrollment: unexpected,
    };
    const ports: DiscoveryRecoveryPorts = {
      claim: () => Effect.die('Claimed after a failed fence commit'),
      publish: unexpected,
      readPendingSlices: () => Effect.die('Enumerated after a failed fence commit'),
      get rebuild(): DiscoveryRecoveryPorts['rebuild'] {
        return expect.unreachable('Rebuild reached before the fence commit');
      },
      state: makeRunState(scope.routineInvoker, { runnerId: laneId }),
    };
    const request = { ...slice, kind: 'RECOVER' } as const;
    const result = yield* Effect.flip(
      recoverDiscoveryScope(
        {
          deadlineMs,
          requests: [{ request, requestId: sealId }],
          runnerId: laneId,
          withLease: (work) => work(scope, store).pipe(Effect.andThen(Effect.fail(failure))),
        },
        ports,
      ),
    );
    expect(result).toBe(failure);
    expect(yield* Ref.get(attempted)).toBe(true);
  }),
);

type ProtectedSlice = Effect.Success<ReturnType<DiscoveryActivationEvidence['readLaneSlice']>>;

const retirementFixture = Effect.fnUntraced(function* fixture(
  targetLane: string,
  sliceId = targetLane,
  sellingLegalEntityId = seller,
) {
  const unit = yield* discoveryProjectionUnit({ laneId: targetLane, tenantId });
  const context = attestOutboxWorkerHandlerContext({
    ...discoveryProjectionWorker,
    attemptNumber: 1,
    claimId: targetLane,
    compositionRevision: 'a'.repeat(64),
    consumerModuleKey: unit.projection.writerModuleKey,
    deliveryId: targetLane,
    domainEventId: sealId,
    legalEntityScope: 'required',
    messageId: sealId,
    tenantId,
    tenantSequenceNo: 44n,
  });
  const lexicalScope = yield* Schema.decodeUnknownEffect(
    LexicalScopeSchema,
    strict,
  )({
    actualLanguage: basis.locale,
    consumer: 'commerce-search',
    storefrontId: slice.storefrontAppId,
    tenantId,
  });
  const profile = yield* Schema.decodeUnknownEffect(
    CoreSearchStructuredProfileSchema,
    strict,
  )({
    analyzer: { kind: 'none' },
    exactTitle: true,
    formatVersion: 2,
    language: basis.locale,
    metrics: [],
    roles: [{ key: 'title', typo: false, weightClass: 'A' }],
  });
  const retired = yield* Ref.make(false);
  const protectedReads = yield* Ref.make(0);
  const protectedSlice = yield* Ref.make<ProtectedSlice | null>(null);
  const ownerReads = yield* Ref.make(0);
  const ownerSeal = yield* Ref.make(seal);
  const evidence = yield* Ref.make(Option.none<DiscoveryActivationRunEvidence>());
  const readStatus = () =>
    Ref.get(ownerSeal).pipe(
      Effect.tap(() => Ref.update(ownerReads, increment)),
      Effect.map((issued) => coverageAnswer({ outcome: 'CURRENT', seal: issued, step: status })),
    );
  const registrations: readonly CoreSearchProjectionRegistration[] = [
    discoveryProjectionRegistration(
      { lexicalScope: () => lexicalScope, profile: () => profile },
      {
        readBuildStatus: readStatus,
        readCatalogBasis: () => Ref.update(ownerReads, increment).pipe(Effect.as(Option.some(basis))),
        readLaneSlice: (target, worker) =>
          Ref.update(protectedReads, increment).pipe(
            Effect.andThen(Effect.all([Ref.get(retired), Ref.get(protectedSlice)])),
            Effect.map(([isRetired, override]) =>
              target.projection.sliceKey === targetLane && worker === context
                ? (override ?? Option.some({ laneId: targetLane, sliceId, state: isRetired ? 'RETIRED' : 'ACTIVE' }))
                : Option.none(),
            ),
          ),
        readRun: () => Ref.get(evidence),
      },
    ),
  ];
  const memory = yield* makeInMemoryCoreSearchCatchUp(registrations).pipe(
    Effect.provideService(CoreSearchProjectionStore, makeInMemoryCoreSearchProjectionStore(registrations)),
  );
  const read = () => memory.projectionStore.readGenerationForWorker(unit, context);
  const fence = Effect.map(read(), (state) => ({
    expectedActiveRevision: state.activeRevision,
    expectedInvalidationRevision: state.invalidationRevision,
  }));
  const roots = yield* Ref.make(0);
  const pages = yield* Ref.make(new Map<string, readonly DiscoveryPageReceipt[]>());
  const bases = yield* Ref.make(new Map<string, DiscoveryActivationRunEvidence>());
  const pins = yield* Ref.make(new Map<string, Parameters<DiscoveryRebuildPorts['pinPublication']>[1]>());
  const claim = (generationKey: string, rebuildVersion: string, runId = generationKey) =>
    ({
      analyzerIdentity: 'none',
      attributeRoleBindings: {},
      context,
      document: {
        binding: {
          fingerprint: coreSearchStructuredProfileFingerprint(profile),
          lexicalScope,
          profile,
          slicePin: coreSearchStableJson(lexicalScope),
        },
        facetOptions: { attributes: [], axes: [], brand: true, categories: true, variantAxes: true },
        lexicalAttributeRefs: [],
      },
      generationKey,
      laneId: targetLane,
      rebuildVersion,
      runId,
      runnerId: targetLane,
      sealRevision: '0',
      sellingLegalEntityId,
      shouldDefer: Effect.succeed(false),
      slice: Schema.decodeUnknownSync(GuestCoverageSliceSchema, strict)(slice),
    }) satisfies ClaimedDiscoveryRun;
  const ports: DiscoveryRebuildPorts = {
    core: memory.projectionStore,
    isLaneSealed: () => Effect.succeed(false),
    owners: {
      catalog: (request) =>
        Ref.update(roots, increment).pipe(
          Effect.map(() => {
            expect(Predicate.isTagged(request, 'ROOT')).toBe(true);
            return catalogAnswer({
              _tag: 'PAGE',
              basis,
              interval: { _tag: 'ROOT', throughProductId: productRef.resourceId },
              position: { _tag: 'SUFFIX_EXHAUSTED' },
              rows: [candidate],
            });
          }),
        ),
      coverage: (request) => {
        switch (request.step) {
          case 'BEGIN': {
            return Effect.succeed(
              coverageAnswer({ buildId: request.buildId, outcome: 'STARTED', sliceBasisKey, step: request.step }),
            );
          }
          case 'PAGE': {
            return Effect.succeed(
              coverageAnswer({
                buildId: request.buildId,
                includedProductRefs: request.productRefs,
                outcome: 'STAGED',
                pageOrdinal: request.pageOrdinal,
                step: request.step,
              }),
            );
          }
          case 'SEAL': {
            const issued = { ...seal, catalogBasis: request.catalogBasis, setId: request.buildId };
            return Ref.set(ownerSeal, issued).pipe(
              Effect.as(coverageAnswer({ outcome: 'SEALED', seal: issued, step: request.step })),
            );
          }
          case status: {
            return readStatus();
          }
          case 'PATCH': {
            return unexpected();
          }
          default: {
            return unexpected();
          }
        }
      },
    },
    pinBase: ({ runId }, value) => Ref.update(bases, (saved) => new Map(saved).set(runId, value)),
    pinPublication: ({ runId }, value) => Ref.update(pins, (saved) => new Map(saved).set(runId, value)),
    readBase: ({ runId }) => Ref.get(bases).pipe(Effect.map((saved) => Option.fromNullishOr(saved.get(runId)))),
    readCatchUp: () => Effect.succeed(Option.none()),
    readClaimStatus: () => Effect.succeed('RUNNING'),
    readPages: (runId) => Ref.get(pages).pipe(Effect.map((saved) => saved.get(runId) ?? [])),
    readPublication: ({ runId }) => Ref.get(pins).pipe(Effect.map((saved) => Option.fromNullishOr(saved.get(runId)))),
    readReleaseHorizons: () => Effect.succeed([]),
    recordStall: () => Effect.void,
    state: {
      finishRun: () => Effect.succeed([{ applied: true }]),
      recordRunPage: ({ cursorAfter, documentCount, fingerprint, pageIndex, runId }) =>
        Ref.update(pages, (saved) =>
          new Map(saved).set(runId, [
            ...(saved.get(runId) ?? []),
            { cursorAfter, documentCount, fingerprint, pageIndex },
          ]),
        ).pipe(Effect.as([{ applied: true }])),
      sealLane: () => Effect.succeed([{ applied: true }]),
      stageLaneSuccessor: () => Effect.succeed([{ applied: true }]),
    },
    withActivationEvidence: (_identity, value, activate) =>
      Ref.set(evidence, Option.some(value)).pipe(
        Effect.andThen(activate),
        Effect.ensuring(Ref.set(evidence, Option.none())),
      ),
  };
  const seed = Effect.fnUntraced(function* seed(generationKey: string, version: string, activate: boolean) {
    if (activate) {
      expect(yield* resumeDiscoveryRun(claim(generationKey, version), ports)).toBe('ACTIVATED');
      return;
    }
    const generation = { ...unit, generationKey };
    const expected = yield* fence;
    yield* memory.projectionStore.rebuildGeneration(
      { ...generation, ...expected, kind: 'begin', rebuildVersion: version },
      context,
    );
    yield* memory.projectionStore.rebuildGeneration(
      {
        ...generation,
        documents: [targetLane, sealId].map((resourceId) => ({
          archived: false,
          facets: [],
          metadata: [],
          projectionVersion: version,
          ref: { moduleId: unit.moduleId, resourceId, resourceType: unit.resourceType, tenantId },
          searchableText: [],
          sourceRevision: '1',
          structured: { codes: [], facets: [], fields: [{ role: 'title', text: 'Lamp' }], members: [], metrics: [] },
          title: 'Lamp',
        })),
        kind: 'stage',
        page: 0,
      },
      context,
    );
  });
  return {
    claim,
    context,
    fence,
    memory,
    ownerReads,
    ports,
    protectedReads,
    protectedSlice,
    read,
    retired,
    roots,
    seed,
    unit,
  };
});

const fixtureId = (id: number) => `ab000000-0000-4000-8000-${id.toString().padStart(12, '0')}`;

it.effect('fences the seller before claiming fresh lanes and resumes only unfinished recovery work', () =>
  Effect.gen(function* verify() {
    yield* TestClock.setTime(0);
    const [oldA, oldB, neighbor, freshA, freshB] = yield* Effect.all([
      retirementFixture(fixtureId(1)),
      retirementFixture(fixtureId(2)),
      retirementFixture(fixtureId(3), fixtureId(3), fixtureId(9)),
      retirementFixture(fixtureId(4), fixtureId(1)),
      retirementFixture(fixtureId(5), fixtureId(2)),
    ] as const);
    yield* oldA.seed(fixtureId(11), '1', true);
    yield* oldB.seed(fixtureId(12), '1', true);
    yield* oldB.seed(fixtureId(13), '2', false);
    yield* neighbor.seed(fixtureId(14), '1', true);
    const before = yield* Effect.all([oldA.read(), oldB.read(), neighbor.read()]);
    const first = { ...freshA.claim(fixtureId(15), '2', fixtureId(21)), runnerId: laneId };
    const second = { ...freshB.claim(fixtureId(16), '3', fixtureId(22)), runnerId: laneId };
    const oldRun = { ...oldB.claim(fixtureId(13), '2'), runnerId: laneId };
    const enrolled = new Map([
      [fixtureId(1), first],
      [fixtureId(2), second],
    ]);
    const receipts = new Map<string, bigint>();
    const claims = new Map([[oldRun.runId, { epoch: 0n, status: 'RUNNING' }]]);
    const published = new Map([
      [fixtureId(1), fixtureId(11)],
      [fixtureId(2), fixtureId(12)],
      [fixtureId(3), fixtureId(14)],
    ]);
    const claimed: string[] = [];
    const epoch = () => BigInt(receipts.size);
    const sealed = new Map<string, ClaimedDiscoveryRun>();
    const trySeal = (run: ClaimedDiscoveryRun) => {
      const claim = claims.get(run.runId);
      if (run.runnerId !== laneId || claim?.epoch !== epoch() || claim.status !== 'RUNNING') {
        return false;
      }
      sealed.set(run.laneId, run);
      return true;
    };
    const promote = (sliceId: string, run: ClaimedDiscoveryRun) => {
      if (run.runnerId !== laneId || claims.get(run.runId)?.epoch !== epoch() || sealed.get(run.laneId) !== run) {
        return false;
      }
      published.set(sliceId, run.generationKey);
      return true;
    };
    const rejectedPromotions = new Set<string>();
    const transactions: string[] = [];
    let committed: readonly string[] = [];
    const scope: Parameters<DiscoveryRecoveryPorts['readPendingSlices']>[0] = {
      legalEntityId: seller,
      routineInvoker: {
        invoke: (definition, args) =>
          Effect.sync(() => {
            expect(definition.name).toBe('commerce_search_recover_seller');
            expect(args[0]).toBe(laneId);
            const requestId = String([...args].at(1));
            expect(committed).toEqual(transactions);
            transactions.push(requestId);
            const previous = receipts.get(requestId);
            if (previous !== undefined) {
              return previous;
            }
            receipts.set(requestId, epoch() + 1n);
            sealed.clear();
            for (const sliceId of enrolled.keys()) {
              published.delete(sliceId);
            }
            for (const [runId, claim] of claims) {
              if (claim.status === 'RUNNING') {
                claims.set(runId, { ...claim, status: 'ABANDONED' });
              }
            }
            return epoch();
          }).pipe(
            Effect.flatMap((committedEpoch) =>
              Schema.decodeUnknownEffect(Schema.Array(definition.resultSchema))([
                { recovery_epoch: committedEpoch.toString() },
              ]).pipe(Effect.orDie),
            ),
          ),
      },
      tenantId,
    };
    const store = {
      acknowledge: unexpected,
      claimLease: unexpected,
      readRequests: unexpected,
      release: unexpected,
      rotateEnrollment: unexpected,
    };
    const ports: DiscoveryRecoveryPorts = {
      claim: (leased, { runnerId, sliceId }) =>
        Effect.sync(() => {
          expect(leased).toBe(scope);
          expect(runnerId).toBe(laneId);
          const run = enrolled.get(sliceId);
          if (run === undefined || published.has(sliceId)) {
            return Option.none();
          }
          if (sealed.get(run.laneId) === run) {
            return Option.some({ phase: 'SEALED' as const, run });
          }
          claimed.push(sliceId);
          claims.set(run.runId, { epoch: epoch(), status: 'RUNNING' });
          return Option.some({ phase: 'BUILD' as const, run });
        }),
      publish: (leased, { run, sliceId }) =>
        Effect.gen(function* publish() {
          expect(leased).toBe(scope);
          expect(sealed.get(run.laneId)).toBe(run);
          if (!rejectedPromotions.has(run.runId)) {
            rejectedPromotions.add(run.runId);
            if (run === first) {
              yield* TestClock.setTime(deadlineMs);
            }
            return false;
          }
          return promote(sliceId, run);
        }),
      readPendingSlices: (leased) =>
        Effect.gen(function* enumerate() {
          expect(leased).toBe(scope);
          expect(committed).toEqual(transactions);
          expect(committed.slice(0, 2)).toEqual([fixtureId(31), fixtureId(32)]);
          expect(epoch()).toBe(2n);
          expect(trySeal(oldRun)).toBe(false);
          expect(promote(fixtureId(2), oldRun)).toBe(false);
          expect(claims.get(oldRun.runId)?.status).toBe('ABANDONED');
          expect(yield* Effect.all([oldA.read(), oldB.read(), neighbor.read()])).toEqual(before);
          expect(published.get(fixtureId(3))).toBe(fixtureId(14));
          if (claimed.length === 0) {
            expect([...published.keys()]).toEqual([fixtureId(3)]);
            expect(yield* Effect.all([Ref.get(freshA.roots), Ref.get(freshB.roots)])).toEqual([0, 0]);
          }
          return [...enrolled.keys()].filter((sliceId) => !published.has(sliceId));
        }),
      rebuild: {
        ...freshA.ports,
        core: {
          readGenerationForWorker: (unit, worker) =>
            (worker === first.context ? freshA : freshB).ports.core.readGenerationForWorker(unit, worker),
          rebuildGeneration: (input, worker) =>
            (worker === first.context ? freshA : freshB).ports.core.rebuildGeneration(input, worker),
        },
        owners: {
          catalog: (request) => (published.has(fixtureId(1)) ? freshB : freshA).ports.owners.catalog(request),
          coverage: (request) => (published.has(fixtureId(1)) ? freshB : freshA).ports.owners.coverage(request),
        },
        state: {
          ...freshA.ports.state,
          finishRun: ({ runId, status: disposition }) =>
            Effect.sync(() => {
              claims.set(runId, { epoch: epoch(), status: disposition });
              return [{ applied: true }] as const;
            }),
          sealLane: ({ laneId: targetLane, runnerId }) =>
            Effect.sync(() => {
              const run = targetLane === first.laneId ? first : second;
              return runnerId === laneId && run.laneId === targetLane && trySeal(run)
                ? ([{ applied: true }] as const)
                : [];
            }),
        },
        withActivationEvidence: (identity, evidence, activate) =>
          (identity.laneId === first.laneId ? freshA : freshB).ports.withActivationEvidence(
            identity,
            evidence,
            activate,
          ),
      },
      state: makeRunState(scope.routineInvoker, { runnerId: laneId }),
    };
    const request = { ...slice, kind: 'RECOVER' } as const;
    const firstRequest = { request, requestId: fixtureId(31) };
    const secondRequest = { request, requestId: fixtureId(32) };
    const input: Parameters<typeof recoverDiscoveryScope>[0] = {
      deadlineMs,
      requests: [firstRequest, firstRequest, secondRequest],
      runnerId: laneId,
      withLease: (work) =>
        work(scope, store).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              committed = [...transactions];
            }),
          ),
        ),
    };
    expect(yield* recoverDiscoveryScope(input, ports)).toEqual({ pending: true, recoveryFenceCommitted: true });
    expect(transactions).toEqual([firstRequest.requestId, secondRequest.requestId]);
    expect(claimed).toEqual([fixtureId(1)]);
    expect((yield* freshA.read()).activeGenerationKey).toBe(first.generationKey);
    expect(published.has(fixtureId(1))).toBe(false);
    const firstRoots = yield* Ref.get(freshA.roots);
    expect(firstRoots).toBeGreaterThan(0);

    expect(
      yield* recoverDiscoveryScope({ ...input, deadlineMs: deadlineMs + 100, requests: [firstRequest] }, ports),
    ).toEqual({ pending: true, recoveryFenceCommitted: true });
    expect(published.get(fixtureId(1))).toBe(first.generationKey);
    expect(published.has(fixtureId(2))).toBe(false);
    const secondRoots = yield* Ref.get(freshB.roots);
    expect(secondRoots).toBeGreaterThan(0);
    expect(
      yield* recoverDiscoveryScope({ ...input, deadlineMs: deadlineMs + 100, requests: [firstRequest] }, ports),
    ).toEqual({ pending: false, recoveryFenceCommitted: true });
    expect(transactions).toEqual([
      firstRequest.requestId,
      secondRequest.requestId,
      firstRequest.requestId,
      firstRequest.requestId,
    ]);
    expect(claimed).toEqual([fixtureId(1), fixtureId(2)]);
    expect(yield* Ref.get(freshA.roots)).toBe(firstRoots);
    expect(yield* Ref.get(freshB.roots)).toBe(secondRoots);
    expect(published.get(fixtureId(2))).toBe(second.generationKey);
    expect((yield* freshB.read()).activeGenerationKey).toBe(second.generationKey);
    expect(yield* neighbor.read()).toEqual(before[2]);
    expect(published.get(fixtureId(3))).toBe(fixtureId(14));
  }).pipe(withStandInDatabaseClock),
);

it.effect('confirms empty activation before one Core retirement batch in either row order', () =>
  Effect.forEach(
    [false, true],
    (reverse) =>
      Effect.gen(function* verify() {
        yield* TestClock.setTime(0);
        const { context, fence, memory, ownerReads, read, retired, seed, unit } = yield* retirementFixture(laneId);
        yield* seed(laneId, '1', true);
        yield* Ref.set(retired, true);
        const initialOwnerReads = yield* Ref.get(ownerReads);
        const intent = { ...(yield* fence), generationKey: sealId, rebuildVersion: '2' };
        const state = yield* Ref.make<DiscoveryRetirementLane['state']>('RETIRED');
        const attempts = yield* Ref.make(0);
        const wrongSlice = yield* Ref.make(false);
        const confirmations = yield* Ref.make(0);
        const batches = yield* Ref.make(0);
        const ports: DiscoveryRetirementPorts = {
          confirmEmpty: (lane, confirmedIntent) =>
            Effect.sync(() => {
              expect(lane).toEqual({ laneId, sliceId: laneId, state: 'RETIRED' });
              expect(confirmedIntent).toEqual(intent);
            }).pipe(
              Effect.andThen(Ref.updateAndGet(confirmations, increment)),
              Effect.flatMap((count) =>
                count === 1 ? Effect.fail(failure) : Ref.set(state, 'EMPTY_ACTIVE').pipe(Effect.as(true)),
              ),
            ),
          core: {
            readGenerationForWorker: memory.projectionStore.readGenerationForWorker,
            rebuildGeneration: (command, worker) => {
              if (!Predicate.hasProperty(command, 'kind') || command.kind !== 'activate') {
                return memory.projectionStore.rebuildGeneration(command, worker);
              }
              return Ref.updateAndGet(attempts, (count) => count + 1).pipe(
                Effect.flatMap((count) =>
                  count === 1
                    ? memory.projectionStore
                        .rebuildGeneration(command, worker)
                        .pipe(Effect.andThen(Effect.fail(failure)))
                    : memory.projectionStore.rebuildGeneration(command, worker),
                ),
              );
            },
            retireGenerations: ({ maxRows, unit: target }, worker) =>
              read().pipe(
                Effect.flatMap((generation) => {
                  expect(generation.activeGenerationKey).toBe(sealId);
                  expect(target).toEqual(unit);
                  expect(worker).toBe(context);
                  expect(maxRows).toBeGreaterThanOrEqual(1);
                  expect(maxRows).toBeLessThanOrEqual(10_000);
                  // Force a multi-batch run against the real Core store with a small row limit.
                  return Ref.update(batches, increment).pipe(
                    Effect.andThen(memory.structuredStore.retireGenerations({ maxRows: 2, unit: target }, worker)),
                  );
                }),
              ),
          },
          finish: () => Effect.void,
          prepareEmpty: () => Effect.succeed(intent),
          readLanes: () =>
            Effect.all([Ref.get(state), Ref.get(wrongSlice)]).pipe(
              Effect.map(([phase, wrong]) => {
                const rows: readonly DiscoveryRetirementLane[] = [
                  { laneId, sliceId: wrong ? seller : laneId, state: phase },
                  { laneId, sliceId: laneId, state: 'SUPERSEDED' },
                ];
                return reverse ? rows.toReversed() : rows;
              }),
            ),
          withRetirementIntent: (worker, target, lane, reserved, work) =>
            Effect.all([Ref.get(retired), Ref.get(state)]).pipe(
              Effect.flatMap(([isRetired, phase]) =>
                isRetired &&
                phase === 'RETIRED' &&
                worker === context &&
                coreSearchStableJson(target) === coreSearchStableJson(unit) &&
                lane.laneId === laneId &&
                lane.sliceId === laneId &&
                reserved === intent
                  ? work
                  : Effect.succeed(false),
              ),
            ),
        };
        const turn = retireDiscoveryLanes({ context, deadlineMs }, ports);
        const failed = {
          lanes: [{ failure: 'UNAVAILABLE', laneId, outcome: 'FAILED', reason: failure.reason }],
          pending: true,
        };
        expect(yield* turn).toEqual(failed);
        expect((yield* read()).activeGenerationKey).toBe(sealId);
        expect(yield* Ref.get(batches)).toBe(0);
        yield* Ref.set(wrongSlice, true);
        expect(yield* turn).toEqual({ lanes: [{ laneId, outcome: 'REFUSED' }], pending: true });
        expect(yield* Ref.get(confirmations)).toBe(0);
        expect(yield* Ref.get(batches)).toBe(0);
        yield* Ref.set(wrongSlice, false);
        expect(yield* turn).toEqual(failed);
        expect((yield* read()).activeGenerationKey).toBe(sealId);
        expect(yield* Ref.get(batches)).toBe(0);
        expect(yield* turn).toEqual({ lanes: [{ laneId, outcome: 'CONTINUES' }], pending: true });
        expect(yield* Ref.get(batches)).toBe(1);
        expect(yield* turn).toEqual({ lanes: [{ laneId, outcome: 'RECLAIMED' }], pending: false });
        expect(yield* Ref.get(batches)).toBe(2);
        expect(yield* Ref.get(attempts)).toBe(3);
        expect((yield* read()).activeRevision).toBe('2');
        expect(yield* Ref.get(ownerReads)).toBe(initialOwnerReads);
      }),
    { concurrency: 1, discard: true },
  ).pipe(withStandInDatabaseClock),
);

it.effect('refuses empty activation when protected retirement evidence is missing or mismatched', () =>
  Effect.forEach(
    [
      Option.none(),
      Option.some({ laneId, sliceId: sealId, state: 'RETIRED' }),
      Option.some({ laneId: sealId, sliceId: laneId, state: 'RETIRED' }),
      Option.some({ laneId, sliceId: laneId, state: 'ACTIVE' }),
    ] satisfies readonly ProtectedSlice[],
    (row) =>
      Effect.gen(function* verify() {
        yield* TestClock.setTime(0);
        const { context, fence, memory, ownerReads, protectedReads, protectedSlice, read, seed, unit } =
          yield* retirementFixture(laneId);
        yield* seed(laneId, '1', true);
        const before = yield* read();
        const initialOwnerReads = yield* Ref.get(ownerReads);
        const initialProtectedReads = yield* Ref.get(protectedReads);
        yield* Ref.set<ProtectedSlice | null>(protectedSlice, row);
        const intent = { ...(yield* fence), generationKey: sealId, rebuildVersion: '2' };
        const job = { laneId, sliceId: laneId, state: 'RETIRED' } as const;
        const reservations = yield* Ref.make(0);
        const ports: DiscoveryRetirementPorts = {
          confirmEmpty: unexpected,
          core: { ...memory.projectionStore, retireGenerations: unexpected },
          finish: unexpected,
          prepareEmpty: () => Effect.succeed(intent),
          readLanes: () => Effect.succeed([job]),
          withRetirementIntent: (worker, target, lane, reserved, work) =>
            Effect.sync(() => {
              expect(worker).toBe(context);
              expect(target).toEqual(unit);
              expect(lane).toBe(job);
              expect(reserved).toBe(intent);
            }).pipe(Effect.andThen(Ref.update(reservations, increment)), Effect.andThen(work)),
        };
        expect(yield* retireDiscoveryLanes({ context, deadlineMs }, ports)).toEqual({
          lanes: [{ failure: 'CORE_REFUSED', laneId, outcome: 'FAILED', reason: expect.any(String) }],
          pending: true,
        });
        const after = yield* read();
        expect(yield* Ref.get(reservations)).toBe(1);
        expect(yield* Ref.get(protectedReads)).toBe(initialProtectedReads + 1);
        expect(after.stage?.generationKey).toBe(sealId);
        expect(after.stage?.documentCount).toBe(0);
        expect(after.activeGenerationKey).toBe(before.activeGenerationKey);
        expect(after.activeRevision).toBe(before.activeRevision);
        expect(yield* Ref.get(ownerReads)).toBe(initialOwnerReads);
      }),
    { concurrency: 1, discard: true },
  ).pipe(withStandInDatabaseClock),
);

it.effect('rejects wrong retirement jobs without displacing re-enrolled staging work', () =>
  Effect.forEach(
    ['slice', 'unit', 'fence', 're-enrolled'] as const,
    (mismatch) =>
      Effect.gen(function* verify() {
        yield* TestClock.setTime(0);
        const { context, fence, memory, read, retired, seed } = yield* retirementFixture(laneId);
        yield* seed(laneId, '1', true);
        yield* Ref.set(retired, true);
        if (mismatch === 're-enrolled') {
          yield* Ref.set(retired, false);
          yield* seed(fixtureId(99), '2', false);
        }
        const before = yield* read();
        if (mismatch === 're-enrolled') {
          expect(before.stage?.generationKey).toBe(fixtureId(99));
          expect(before.stage?.documentCount).toBeGreaterThan(0);
        }
        const pre = yield* fence;
        const ports: DiscoveryRetirementPorts = {
          confirmEmpty: unexpected,
          core: { ...memory.projectionStore, retireGenerations: unexpected },
          finish: unexpected,
          prepareEmpty: () =>
            Effect.succeed({
              ...pre,
              expectedActiveRevision: mismatch === 'fence' ? '0' : pre.expectedActiveRevision,
              generationKey: sealId,
              rebuildVersion: '2',
            }),
          readLanes: () =>
            Effect.succeed([
              {
                laneId: mismatch === 'unit' ? sealId : laneId,
                sliceId: mismatch === 'slice' ? sealId : laneId,
                state: 'RETIRED',
              },
            ]),
          withRetirementIntent: (worker, _unit, lane, _intent, work) =>
            Ref.get(retired).pipe(
              Effect.flatMap((isRetired) =>
                isRetired && worker === context && lane.laneId === laneId && lane.sliceId === laneId
                  ? work
                  : Effect.succeed(false),
              ),
            ),
        };
        expect(yield* retireDiscoveryLanes({ context, deadlineMs }, ports)).toEqual({
          lanes: [
            mismatch === 'fence'
              ? { failure: 'CORE_REFUSED', laneId, outcome: 'FAILED', reason: expect.any(String) }
              : { laneId: mismatch === 'unit' ? sealId : laneId, outcome: 'REFUSED' },
          ],
          pending: true,
        });
        expect(yield* read()).toEqual(before);
      }),
    { concurrency: 1, discard: true },
  ).pipe(withStandInDatabaseClock),
);

it.effect('reclaims superseded rows without replacing active or staging generations', () =>
  Effect.gen(function* verify() {
    yield* TestClock.setTime(0);
    const { context, memory, read, seed } = yield* retirementFixture(laneId);
    yield* seed(seller, '1', true);
    yield* seed(laneId, '2', true);
    yield* seed(sealId, '3', false);
    const before = yield* read();
    expect(before.activeGenerationKey).toBe(laneId);
    expect(before.stage?.generationKey).toBe(sealId);
    const deleted = yield* Ref.make(0);
    const ports: DiscoveryRetirementPorts = {
      confirmEmpty: unexpected,
      core: {
        ...memory.projectionStore,
        retireGenerations: (command, worker) =>
          memory.structuredStore
            .retireGenerations(command, worker)
            .pipe(Effect.tap(({ deletedRows }) => Ref.set(deleted, deletedRows))),
      },
      finish: () => Effect.void,
      prepareEmpty: unexpected,
      readLanes: () => Effect.succeed([{ laneId, sliceId: laneId, state: 'SUPERSEDED' }]),
      withRetirementIntent: unexpected,
    };
    expect(yield* retireDiscoveryLanes({ context, deadlineMs }, ports)).toEqual({
      lanes: [{ laneId, outcome: 'RECLAIMED' }],
      pending: false,
    });
    expect(yield* Ref.get(deleted)).toBeGreaterThan(0);
    expect(yield* read()).toEqual(before);
  }).pipe(withStandInDatabaseClock),
);
