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

import type { makeDiscoveryBuildSources } from '../owner-sources/clients.ts';

import type { RunnerRequest } from './run.ts';

interface ReconcileInput {
  readonly deadlineMs: number;
  readonly requests: readonly RunnerRequest[];
}
type Sources = ReturnType<typeof makeDiscoveryBuildSources>;
type Request<K extends keyof Sources> = Parameters<Sources[K]>[0];
type OwnerFailure = Effect.Error<ReturnType<Sources['catalog']>>;

interface DocumentEvidence {
  readonly docDigest: string;
  readonly ref: CatalogSearchProductRef;
}

export interface DiscoveryReconciliationLane {
  readonly catalogBasis: CatalogSearchBasis;
  readonly coverage: Extract<Request<'coverage'>, { step: 'STATUS' }>;
  /** Changes whenever the pinned generation or its serving evidence changes. */
  readonly evidenceKey: string;
  readonly laneId: string;
  readonly slice: Request<'sliceBasis'>;
  readonly sliceBasisKey: string;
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

interface LaneExpiry {
  readonly laneId: string;
  readonly validUntilMs: number;
}

export interface ReconciliationPass {
  readonly enrolledExpiries: readonly LaneExpiry[];
  readonly nextPassMs: number;
  readonly remaining: readonly LaneProgress[];
  readonly requestIds: readonly string[];
}

export interface DiscoveryReconciliationPorts {
  readonly owners: Sources;
  /** Read an ordered page pinned to evidenceKey, or fail if the snapshot is gone. */
  readonly readDigests: (
    lane: DiscoveryReconciliationLane,
    offset: number,
    limit: number,
  ) => Effect.Effect<readonly DocumentEvidence[], OwnerFailure>;
  /** Read the seller checkpoint and current lanes; initialize the checkpoint with empty work and enrollment. */
  readonly readSchedule: () => Effect.Effect<
    { readonly lanes: readonly DiscoveryReconciliationLane[]; readonly pass: ReconciliationPass },
    OwnerFailure
  >;
  /** A durable V-25 rebuild request, fenced against the lane snapshot. */
  readonly requestRebuild: (lane: DiscoveryReconciliationLane) => Effect.Effect<void, OwnerFailure>;
  /** Atomically persist work and its enrollment edges under the seller lease, even when work is empty. */
  readonly writePass: (pass: ReconciliationPass) => Effect.Effect<void, OwnerFailure>;
}

const retry = 'RETRY';
const done = 'DONE';
const digests = 'DIGESTS';
const restart = 'RESTART';
const rebuild = 'REBUILD';
const nextGroup = 'NEXT_GROUP';

const pendingExpiries = (lanes: readonly DiscoveryReconciliationLane[], enrolled: ReadonlyMap<string, number>) =>
  lanes.flatMap(({ laneId, validUntilMs }) =>
    validUntilMs === undefined || enrolled.get(laneId) === validUntilMs ? [] : [{ laneId, validUntilMs }],
  );

const earliest = (nextPassMs: number, expiries: readonly LaneExpiry[]) => {
  let wake = nextPassMs;
  for (const { validUntilMs } of expiries) {
    wake = Math.min(wake, validUntilMs);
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
      (row, index) => Predicate.isTagged(row, 'CANDIDATE') && row.docDigest === batch[index]?.docDigest,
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
  enrolled: Map<string, number>,
  due: readonly LaneExpiry[],
  intervalDue: boolean,
  fresh: readonly RunnerRequest[],
) => {
  const dueIds = new Set(due.map(({ laneId }) => laneId));
  for (const { laneId, slice } of current) {
    const previous = remaining.get(laneId);
    if (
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
  for (const { laneId, validUntilMs } of due) {
    enrolled.set(laneId, validUntilMs);
  }
};

export const reconcileDiscoveryLanes = Effect.fn('CommerceSearch.reconcileDiscoveryLanes')(function* reconcile(
  input: ReconcileInput,
  ports: DiscoveryReconciliationPorts,
) {
  const now = yield* Clock.currentTimeMillis;
  const { lanes: current, pass } = yield* ports.readSchedule();
  const lanes = new Map(current.map((lane) => [lane.laneId, lane]));
  const enrolled = new Map(pass.enrolledExpiries.map(({ laneId, validUntilMs }) => [laneId, validUntilMs]));
  const expiries = pendingExpiries(current, enrolled);
  const due = expiries.filter(({ validUntilMs }) => validUntilMs <= now);
  const intervalDue = pass.nextPassMs <= now;
  const requests = input.requests.filter(({ request }) => request.kind === 'RECONCILE');
  const previousIds = new Set(pass.requestIds);
  const fresh = requests.filter(({ requestId }) => !previousIds.has(requestId));
  let checkpoint = pass;
  // Replacing an existing entry resets its stamps without moving its place in line.
  const remaining = new Map(pass.remaining.map((work) => [work.laneId, work]));
  const persist = () => ports.writePass({ ...checkpoint, remaining: [...remaining.values()] });
  if (intervalDue || due.length > 0 || fresh.length > 0) {
    mergeEnrollment(current, remaining, enrolled, due, intervalDue, fresh);
    checkpoint = {
      enrolledExpiries: [...enrolled].flatMap(([laneId, validUntilMs]) =>
        lanes.has(laneId) ? [{ laneId, validUntilMs }] : [],
      ),
      nextPassMs: intervalDue ? now + PROJECTION_RECONCILIATION_INTERVAL_MS : pass.nextPassMs,
      remaining: [],
      requestIds: requests.map(({ requestId }) => requestId),
    };
    yield* persist();
  }
  const wakeAtMs = earliest(checkpoint.nextPassMs, pendingExpiries(current, enrolled));
  const visit = Effect.fn('CommerceSearch.visitReconciliationLane')(function* visit(work: LaneProgress) {
    if ((yield* Clock.currentTimeMillis) >= input.deadlineMs) {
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
  const pending = remaining.size > 0;
  return { pending, wakeAtMs: pending ? Math.min(now, wakeAtMs) : wakeAtMs };
});
