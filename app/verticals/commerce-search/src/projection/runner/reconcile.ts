import {
  CATALOG_SEARCH_REF_LIMIT,
  sameCatalogSearchBasis,
} from '@app/catalog-selection-contracts/catalog-search-basis';
import type {
  CatalogSearchBasis,
  CatalogSearchProductRef,
} from '@app/catalog-selection-contracts/catalog-search-basis';
import { catalogSearchSourceResponseMatchesRequest } from '@app/catalog-selection-contracts/catalog-search-source-contract';
import { Clock, Effect, Option, Predicate, Result } from 'effect';

import { PROJECTION_RECONCILIATION_INTERVAL_MS } from '../../configuration/lifecycle/status.ts';

import type { GuestCoverageBuildResponse } from '@app/assortment-contracts/guest-discovery-coverage';

import type { GuestDiscoverySources } from '../owner-sources/clients.ts';
import type { DiscoveryCoverageSlice, DiscoveryCoverageStatusRequest } from '../slice/coverage.ts';

import type { RunnerRequest } from './run.ts';

interface ReconcileInput {
  readonly deadlineMs: number;
  readonly requests: readonly RunnerRequest[];
}
type OwnerFailure = Effect.Error<ReturnType<GuestDiscoverySources['catalog']>>;

/** What one lane's slice basis owner answers; only the outcome and the basis key decide a lane. */
type LaneBasisAnswer =
  | { readonly basis: { readonly basisKey: string }; readonly outcome: 'ELIGIBLE_PROJECTION_BASIS' }
  | { readonly outcome: 'NOT_APPLICABLE' }
  | { readonly outcome: 'UNAVAILABLE' };

/** The owner reads of a lane, each answered by the owner of that lane's own audience (Guest or one company). */
interface Sources {
  readonly catalog: GuestDiscoverySources['catalog'];
  readonly coverage: (
    request: DiscoveryCoverageStatusRequest,
  ) => Effect.Effect<GuestCoverageBuildResponse, OwnerFailure>;
  readonly sliceBasis: (slice: DiscoveryCoverageSlice) => Effect.Effect<LaneBasisAnswer, OwnerFailure>;
}
type Request<K extends 'catalog'> = Parameters<Sources[K]>[0];

interface DocumentEvidence {
  readonly docDigest: string;
  readonly ref: CatalogSearchProductRef;
}

export interface DiscoveryReconciliationLane {
  readonly catalogBasis: CatalogSearchBasis;
  readonly coverage: DiscoveryCoverageStatusRequest;
  /** Changes whenever the pinned generation or its serving evidence changes. */
  readonly evidenceKey: string;
  readonly laneId: string;
  /** The lane's local release horizon (a merchandising edge), earlier than the seal it never shortens. */
  readonly releaseDeadlineMs?: number;
  readonly slice: DiscoveryCoverageSlice;
  readonly sliceBasisKey: string;
  /** The end of the Assortment seal the lane serves under. */
  readonly validUntilMs?: number;
}

interface DigestSplit {
  readonly endOffset: number;
  readonly limit: number;
}

interface LaneProgress {
  readonly digestSplit?: DigestSplit;
  readonly evidenceKey?: string;
  readonly laneId: string;
  readonly offset: number;
  readonly rebuildEvidenceKey?: string;
  readonly refreshStamps?: boolean;
}

/** A SEAL end refreshes the owner stamps; a reached local RELEASE edge always requests a fresh publication. */
interface LaneExpiry {
  readonly edge: 'RELEASE' | 'SEAL';
  readonly endMs: number;
  readonly laneId: string;
}

export interface ReconciliationPass {
  readonly enrolledExpiries: readonly LaneExpiry[];
  readonly nextPassMs: number;
  /** The seller's notice generation this pass enrolled against; a newer one re-enrolls every lane. */
  readonly noticeGeneration: string;
  readonly remaining: readonly LaneProgress[];
  readonly requestIds: readonly string[];
}

export interface DiscoveryReconciliationPorts {
  /**
   * Record the basis Customer Context names now on every known tuple's live Guest slice, and re-decide its company
   * slices from the B2B basis and enrolment. Runs once per enrolled pass (periodic, explicit or after a notice); it
   * never fails and never holds the pass.
   */
  readonly maintainSlices: Effect.Effect<void>;
  readonly owners: Sources;
  /** Return drift for corrupt serving evidence; fail to retry an unavailable or stale snapshot. */
  readonly readDigests: (
    lane: DiscoveryReconciliationLane,
    offset: number,
    limit: number,
  ) => Effect.Effect<readonly DocumentEvidence[] | 'drift', OwnerFailure>;
  /**
   * Read the seller checkpoint, the seller's current notice generation and the current lanes under the lease;
   * initialize the checkpoint with empty work and enrollment.
   */
  readonly readSchedule: () => Effect.Effect<
    {
      readonly lanes: readonly DiscoveryReconciliationLane[];
      readonly noticeGeneration: string;
      readonly pass: ReconciliationPass;
    },
    OwnerFailure
  >;
  /** A durable V-25 rebuild request, fenced against the lane snapshot. */
  readonly requestRebuild: (lane: DiscoveryReconciliationLane) => Effect.Effect<void, OwnerFailure>;
  /**
   * Atomically persist work, its enrollment edges and the due time under the seller lease, even when work is
   * empty. The store postpones the due time only while `pass.noticeGeneration` is still the seller's current
   * generation and returns that current generation.
   */
  readonly writePass: (
    pass: ReconciliationPass,
    dueAtMs: number,
  ) => Effect.Effect<{ readonly noticeGeneration: string }, OwnerFailure>;
}

const retry = 'RETRY';
const done = 'DONE';
const digests = 'DIGESTS';
const restart = 'RESTART';
const rebuild = 'REBUILD';
const nextGroup = 'NEXT_GROUP';

const edgeKey = ({ edge, laneId }: Pick<LaneExpiry, 'edge' | 'laneId'>) => `${edge}:${laneId}`;

const laneEdges = ({ laneId, releaseDeadlineMs, validUntilMs }: DiscoveryReconciliationLane): readonly LaneExpiry[] => [
  ...(validUntilMs === undefined ? [] : [{ edge: 'SEAL' as const, endMs: validUntilMs, laneId }]),
  ...(releaseDeadlineMs === undefined ? [] : [{ edge: 'RELEASE' as const, endMs: releaseDeadlineMs, laneId }]),
];

const pendingExpiries = (lanes: readonly DiscoveryReconciliationLane[], enrolled: ReadonlyMap<string, LaneExpiry>) =>
  lanes.flatMap((lane) => laneEdges(lane).filter((expiry) => enrolled.get(edgeKey(expiry))?.endMs !== expiry.endMs));

const earliest = (nextPassMs: number, expiries: readonly LaneExpiry[]) => {
  let wake = nextPassMs;
  for (const { endMs } of expiries) {
    wake = Math.min(wake, endMs);
  }
  return wake;
};

const restartProvesDrift = (
  lane: DiscoveryReconciliationLane,
  request: Request<'catalog'>,
  response: Extract<Effect.Success<ReturnType<Sources['catalog']>>, { readonly _tag: typeof restart }>,
) =>
  catalogSearchSourceResponseMatchesRequest(request, response) &&
  response.currentBasis.tenantId === lane.catalogBasis.tenantId &&
  response.currentBasis.locale === lane.catalogBasis.locale &&
  !sameCatalogSearchBasis(response.currentBasis, lane.catalogBasis);

const compareDigests = Effect.fn('CommerceSearch.compareDiscoveryDigests')(function* compare(
  lane: DiscoveryReconciliationLane,
  { digestSplit, offset }: LaneProgress,
  deadlineMs: number,
  ports: DiscoveryReconciliationPorts,
): Effect.fn.Return<
  typeof done | typeof retry | typeof rebuild | { readonly verifiedCount: number } | DigestSplit,
  OwnerFailure
> {
  const limit =
    digestSplit === undefined ? CATALOG_SEARCH_REF_LIMIT : Math.min(digestSplit.limit, digestSplit.endOffset - offset);
  const batch = yield* ports.readDigests(lane, offset, limit);
  if (batch === 'drift') {
    return rebuild;
  }
  if (batch.length === 0) {
    return digestSplit === undefined ? done : retry;
  }
  if ((yield* Clock.currentTimeMillis) >= deadlineMs) {
    return retry;
  }
  const request = {
    _tag: 'BY_REFS',
    locale: lane.catalogBasis.locale,
    productRefs: batch.map(({ ref }) => ref),
  } as const;
  const response = yield* ports.owners.catalog(request);
  if (Predicate.isTagged(response, restart)) {
    return restartProvesDrift(lane, request, response) ? rebuild : retry;
  }
  if (Predicate.isTagged(response, 'UNAVAILABLE') && batch.length > 1) {
    return { endOffset: digestSplit?.endOffset ?? offset + batch.length, limit: Math.ceil(batch.length / 2) };
  }
  if (
    !Predicate.isTagged(response, 'REFS') ||
    !catalogSearchSourceResponseMatchesRequest(request, response) ||
    response.basis.tenantId !== lane.catalogBasis.tenantId
  ) {
    return retry;
  }
  if (
    !sameCatalogSearchBasis(lane.catalogBasis, response.basis) ||
    response.rows.length !== batch.length ||
    !response.rows.every(
      (row, index) =>
        (Predicate.isTagged(row, 'CANDIDATE') || (Predicate.isTagged(row, 'CANDIDATE_PART') && row.part === 0)) &&
        row.docDigest === batch[index]?.docDigest,
    )
  ) {
    return rebuild;
  }
  return digestSplit === undefined && batch.length < limit ? done : { verifiedCount: batch.length };
});

const compareStamps = Effect.fn('CommerceSearch.compareDiscoveryStamps')(function* compare(
  lane: DiscoveryReconciliationLane,
  ports: DiscoveryReconciliationPorts,
): Effect.fn.Return<typeof rebuild | typeof retry | typeof digests> {
  const request = { _tag: 'ROOT', limit: 1, locale: lane.catalogBasis.locale } as const;
  // An invalidating reply short-circuits the parallel reads. Unavailable replies do not.
  const valid = yield* Effect.result(
    Effect.all(
      [
        Effect.option(ports.owners.catalog(request)).pipe(
          Effect.flatMap((answer) => {
            const page = Option.getOrUndefined(answer);
            if (Predicate.isTagged(page, restart)) {
              return restartProvesDrift(lane, request, page) ? Effect.fail(rebuild) : Effect.succeed(false);
            }
            if (
              !Predicate.isTagged(page, 'PAGE') ||
              page.basis.tenantId !== lane.catalogBasis.tenantId ||
              !catalogSearchSourceResponseMatchesRequest(request, page)
            ) {
              return Effect.succeed(false);
            }
            return sameCatalogSearchBasis(page.basis, lane.catalogBasis) ? Effect.succeed(true) : Effect.fail(rebuild);
          }),
        ),
        Effect.option(ports.owners.coverage(lane.coverage)).pipe(
          Effect.flatMap((answer) => {
            const status = Option.getOrUndefined(answer);
            if (status?.step !== 'STATUS') {
              return Effect.succeed(false);
            }
            return status.outcome === 'CURRENT' &&
              status.seal.setId === lane.coverage.seal.setId &&
              status.seal.digest === lane.coverage.seal.digest &&
              status.seal.sliceBasisKey === lane.sliceBasisKey
              ? Effect.succeed(true)
              : Effect.fail(rebuild);
          }),
        ),
        Effect.option(ports.owners.sliceBasis(lane.slice)).pipe(
          Effect.flatMap((answer) => {
            const basis = Option.getOrUndefined(answer);
            if (basis === undefined || basis.outcome === 'UNAVAILABLE') {
              return Effect.succeed(false);
            }
            return basis.outcome === 'ELIGIBLE_PROJECTION_BASIS' && basis.basis.basisKey === lane.sliceBasisKey
              ? Effect.succeed(true)
              : Effect.fail(rebuild);
          }),
        ),
      ],
      { concurrency: 3 },
    ),
  );
  if (!Result.isSuccess(valid)) {
    return rebuild;
  }
  return valid.success.every(Boolean) ? digests : retry;
});

const mergeEnrollment = (
  current: readonly DiscoveryReconciliationLane[],
  remaining: Map<string, LaneProgress>,
  enrolled: Map<string, LaneExpiry>,
  due: readonly LaneExpiry[],
  enrollment: { readonly fresh: readonly RunnerRequest[]; readonly intervalDue: boolean; readonly noticed: boolean },
) => {
  const { fresh, intervalDue, noticed } = enrollment;
  const dueIds = new Set(due.flatMap(({ edge, laneId }) => (edge === 'SEAL' ? [laneId] : [])));
  for (const { laneId, slice } of current) {
    const previous = remaining.get(laneId);
    if (
      noticed ||
      fresh.some(
        ({ request }) =>
          request.languageTag === slice.languageTag &&
          request.marketId === slice.marketId &&
          request.storefrontAppId === slice.storefrontAppId,
      )
    ) {
      const reset = { laneId, offset: 0, refreshStamps: true };
      if (previous?.rebuildEvidenceKey === undefined) {
        remaining.set(laneId, reset);
      } else {
        remaining.set(laneId, { ...reset, rebuildEvidenceKey: previous.rebuildEvidenceKey });
      }
    } else if (intervalDue || dueIds.has(laneId)) {
      remaining.set(laneId, { laneId, offset: 0, ...previous, refreshStamps: true });
    }
  }
  // The owner stamps cannot move a reached local edge: only a fresh publication may serve past it.
  const lanes = new Map(current.map((lane) => [lane.laneId, lane]));
  for (const expiry of due) {
    const lane = lanes.get(expiry.laneId);
    if (expiry.edge === 'RELEASE' && lane !== undefined) {
      const refresh = remaining.get(lane.laneId)?.refreshStamps === true ? { refreshStamps: true } : {};
      remaining.set(lane.laneId, { laneId: lane.laneId, offset: 0, rebuildEvidenceKey: lane.evidenceKey, ...refresh });
    }
    enrolled.set(edgeKey(expiry), expiry);
  }
};

export const reconcileDiscoveryLanes = Effect.fn('CommerceSearch.reconcileDiscoveryLanes')(function* reconcile(
  input: ReconcileInput,
  ports: DiscoveryReconciliationPorts,
) {
  const now = yield* Clock.currentTimeMillis;
  const { lanes: current, noticeGeneration, pass } = yield* ports.readSchedule();
  const lanes = new Map(current.map((lane) => [lane.laneId, lane]));
  const enrolled = new Map(pass.enrolledExpiries.map((expiry) => [edgeKey(expiry), expiry]));
  const due = pendingExpiries(current, enrolled).filter(({ endMs }) => endMs <= now);
  const intervalDue = pass.nextPassMs <= now;
  // A notice accepted after this pass enrolled re-checks every lane, the ones already checked included.
  const noticed = noticeGeneration !== pass.noticeGeneration;
  const requests = input.requests.filter(({ request }) => request.kind === 'RECONCILE');
  const previousIds = new Set(pass.requestIds);
  const fresh = requests.filter(({ requestId }) => !previousIds.has(requestId));
  let checkpoint = pass;
  let superseded = false;
  // Replacing an existing entry resets its stamps without moving its place in line.
  const remaining = new Map(pass.remaining.map((work) => [work.laneId, work]));
  if (intervalDue || due.length > 0 || fresh.length > 0 || noticed) {
    if (intervalDue || fresh.length > 0 || noticed) {
      yield* ports.maintainSlices;
    }
    mergeEnrollment(current, remaining, enrolled, due, { fresh, intervalDue, noticed });
    checkpoint = {
      enrolledExpiries: [...enrolled.values()].filter(({ laneId }) => lanes.has(laneId)),
      nextPassMs: intervalDue ? now + PROJECTION_RECONCILIATION_INTERVAL_MS : pass.nextPassMs,
      noticeGeneration,
      remaining: [],
      requestIds: requests.map(({ requestId }) => requestId),
    };
  }
  // The earliest applicable end of every lane edge not yet enrolled, or the next periodic pass.
  const wakeAtMs = earliest(checkpoint.nextPassMs, pendingExpiries(current, enrolled));
  // A notice accepted during this turn leaves the due time unpostponed; the next turn enrolls it.
  const persist = () =>
    ports.writePass({ ...checkpoint, remaining: [...remaining.values()] }, wakeAtMs).pipe(
      Effect.flatMap(({ noticeGeneration: stored }) =>
        Effect.sync(() => {
          superseded ||= stored !== checkpoint.noticeGeneration;
        }),
      ),
    );
  if (checkpoint !== pass) {
    yield* persist();
  }
  const visit = Effect.fn('CommerceSearch.visitReconciliationLane')(function* visit(work: LaneProgress) {
    if (superseded || (yield* Clock.currentTimeMillis) >= input.deadlineMs) {
      return;
    }
    // Rotate durably before any owner can stall or the dispatcher interrupts this turn.
    remaining.delete(work.laneId);
    remaining.set(work.laneId, work);
    yield* persist();
    const lane = lanes.get(work.laneId);
    let progress = work;
    const save = (next: LaneProgress) => {
      progress = next;
      remaining.set(work.laneId, next);
      return persist();
    };
    const requestRebuild = (target: DiscoveryReconciliationLane) =>
      ports.requestRebuild(target).pipe(
        Effect.as<typeof done>(done),
        Effect.orElseSucceed((): typeof retry => retry),
      );
    const requireRebuild = (target: DiscoveryReconciliationLane) =>
      save({ laneId: target.laneId, offset: 0, rebuildEvidenceKey: target.evidenceKey }).pipe(
        Effect.flatMap(() => requestRebuild(target)),
      );
    const verifyDigestGroup = Effect.fn('CommerceSearch.verifyReconciliationDigestGroup')(function* verify(
      target: DiscoveryReconciliationLane,
    ) {
      const outcome = yield* Effect.result(compareDigests(target, progress, input.deadlineMs, ports));
      if (!Result.isSuccess(outcome)) {
        return retry;
      }
      if (outcome.success === rebuild) {
        return yield* requireRebuild(target);
      }
      if (outcome.success === done || outcome.success === retry) {
        return outcome.success;
      }
      if ('verifiedCount' in outcome.success) {
        const offset = progress.offset + outcome.success.verifiedCount;
        const next = { evidenceKey: target.evidenceKey, laneId: target.laneId, offset };
        const split = progress.digestSplit;
        yield* save(split !== undefined && offset < split.endOffset ? { ...next, digestSplit: split } : next);
      } else {
        yield* save({ ...progress, digestSplit: outcome.success });
      }
      return nextGroup;
    });
    const check = Effect.fn('CommerceSearch.checkReconciliationLane')(function* checkLane(): Effect.fn.Return<
      typeof done | typeof retry,
      OwnerFailure
    > {
      if (lane === undefined) {
        return done;
      }
      if ((yield* Clock.currentTimeMillis) >= input.deadlineMs) {
        return retry;
      }
      if (progress.rebuildEvidenceKey === lane.evidenceKey) {
        const write = yield* requestRebuild(lane);
        if (write === retry || progress.refreshStamps !== true) {
          return write;
        }
        yield* save({ laneId: lane.laneId, offset: 0, refreshStamps: true });
        return yield* check();
      }
      if (progress.rebuildEvidenceKey !== undefined) {
        yield* save({ laneId: lane.laneId, offset: 0, refreshStamps: true });
        return yield* check();
      }
      if (progress.refreshStamps === true || progress.evidenceKey !== lane.evidenceKey) {
        const stamps = yield* compareStamps(lane, ports);
        if (stamps === rebuild) {
          return yield* requireRebuild(lane);
        }
        if (stamps === retry) {
          return retry;
        }
        const split = progress.evidenceKey === lane.evidenceKey ? progress.digestSplit : undefined;
        const checked = {
          evidenceKey: lane.evidenceKey,
          laneId: lane.laneId,
          offset: progress.evidenceKey === lane.evidenceKey ? progress.offset : 0,
        };
        yield* save(split === undefined ? checked : { ...checked, digestSplit: split });
      }
      if ((yield* Clock.currentTimeMillis) >= input.deadlineMs) {
        return retry;
      }
      const outcome = yield* verifyDigestGroup(lane);
      if (outcome !== nextGroup) {
        return outcome;
      }
      return yield* check();
    });
    if ((yield* check()) === done) {
      remaining.delete(work.laneId);
      yield* persist();
    }
  });
  yield* Effect.forEach([...remaining.values()], visit, { concurrency: 1, discard: true });
  const pending = superseded || remaining.size > 0;
  return { pending, wakeAtMs: pending ? Math.min(now, wakeAtMs) : wakeAtMs };
});
