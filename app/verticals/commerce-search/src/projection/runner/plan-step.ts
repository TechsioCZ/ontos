import type { GuestDiscoverySliceBasisRequest } from '@app/commerce-customer-context-contracts/guest-discovery-slice-basis';
import { Clock, Effect, Option } from 'effect';

import { planCounterpartySlices, planEnrolledSlices } from '../slice/planner.ts';
import type {
  CounterpartyBasisObservation,
  CounterpartySlicePlan,
  EnrolledCounterpartiesObservation,
  SliceBasisObservation,
  SliceDecision,
  SliceEnrollment,
  SlicePlanningScope,
  StoredSlice,
} from '../slice/planner.ts';

export type SliceMutation = Extract<SliceDecision, { kind: 'KEEP' | 'PLAN' | 'RETIRE' }>;

/** What Customer Context says about the companies of one tuple: the B2B basis, and the enrolled set when eligible. */
export interface CompanyObservation {
  readonly basis: CounterpartyBasisObservation;
  readonly enrolled: EnrolledCounterpartiesObservation | null;
}

interface PlanSlicesInput<E, R> {
  /**
   * Persist only these exact-slice decisions, fenced by the current runner lease, and remember the enrolled tuple in
   * the same transaction that acknowledges its requests.
   */
  readonly apply: (
    decisions: readonly SliceMutation[],
    requestIds: readonly string[],
    enrollment: SliceEnrollment,
  ) => Effect.Effect<void, E, R>;
  readonly deadlineMs: number;
  readonly enrollments: readonly { enrollment: SliceEnrollment; requestId: string }[];
  readonly readBasis: (request: GuestDiscoverySliceBasisRequest) => Effect.Effect<SliceBasisObservation, E, R>;
  /** Never fails: an owner that cannot answer is an UNAVAILABLE observation. */
  readonly readCompanies: (enrollment: SliceEnrollment) => Effect.Effect<CompanyObservation, never, R>;
  readonly readSlices: Effect.Effect<readonly StoredSlice[], E, R>;
  readonly scope: SlicePlanningScope;
}

/** Only a plan, a retirement or a revised basis writes; an unchanged or refused decision leaves the slice alone. */
const mutationsOf = (decisions: readonly SliceDecision[]): readonly SliceMutation[] =>
  decisions.flatMap((decision) =>
    decision.kind === 'PLAN' || decision.kind === 'RETIRE' || (decision.kind === 'KEEP' && decision.basisChanged)
      ? [decision]
      : [],
  );

const logUndecided = (enrollment: SliceEnrollment, plan: Exclude<CounterpartySlicePlan, { kind: 'DECIDED' }>) =>
  Effect.logInfo('Company discovery slices of a tuple stay unchanged until Customer Context decides them').pipe(
    Effect.annotateLogs({ outcome: plan.kind, reason: plan.reason, storefrontAppId: enrollment.storefrontAppId }),
  );

/**
 * The company slice mutations of one tuple. An undecided tuple keeps every company slice exactly as it is: an
 * unavailable owner never retires a company and never plans one.
 */
export const companyMutations = Effect.fn('CommerceSearch.planCompanySlices')(function* companyMutations<R>(
  input: {
    readonly enrollment: SliceEnrollment;
    readonly readCompanies: PlanSlicesInput<never, R>['readCompanies'];
    readonly scope: SlicePlanningScope;
  },
  slices: readonly StoredSlice[],
) {
  const { basis, enrolled } = yield* input.readCompanies(input.enrollment);
  const plan = planCounterpartySlices({ basis, enrolled, enrollment: input.enrollment, scope: input.scope, slices });
  if (plan.kind !== 'DECIDED') {
    yield* logUndecided(input.enrollment, plan);
    return [];
  }
  return mutationsOf(plan.decisions);
});

export const groupEnrollments = <A>(items: readonly A[], enrollmentOf: (item: A) => SliceEnrollment) => {
  const units = new Map<string, A[]>();
  for (const item of items) {
    const enrollment = enrollmentOf(item);
    const key = [enrollment.languageTag, enrollment.marketId, enrollment.storefrontAppId]
      .map((part) => `${part.length}:${part}`)
      .join('');
    const existing = units.get(key);
    if (existing === undefined) {
      units.set(key, [item]);
    } else {
      existing.push(item);
    }
  }
  return [...units.values()];
};

/**
 * Re-decide the company slices of every tuple an ENROLL of the seller was ever acknowledged for, so a company that
 * joins gets its slice and one that leaves loses it at the next reconciliation pass. The tuple itself is the anchor,
 * not a stored slice: a B2B-only storefront has no Guest slice, and its companies may be unknown or none at the
 * ENROLL. Each tuple commits on its own; one undecided tuple leaves the others free to move.
 */
export const maintainCompanySlices = Effect.fn('CommerceSearch.maintainCompanySlices')(function* maintain<E, R>(input: {
  readonly apply: (decisions: readonly SliceMutation[]) => Effect.Effect<void, E, R>;
  readonly deadlineMs: number;
  readonly readCompanies: PlanSlicesInput<E, R>['readCompanies'];
  readonly readSlices: Effect.Effect<readonly StoredSlice[], E, R>;
  readonly readTuples: Effect.Effect<readonly SliceEnrollment[], E, R>;
  readonly scope: SlicePlanningScope;
}) {
  const tuples = groupEnrollments(yield* input.readTuples, (enrollment) => enrollment).flatMap((group) =>
    group.slice(0, 1),
  );
  const decideTuple = Effect.fn('CommerceSearch.maintainTupleCompanies')(function* decideTuple(
    enrollment: SliceEnrollment,
  ) {
    // Tuples past the turn deadline wait for the next pass.
    if ((yield* Clock.currentTimeMillis) >= input.deadlineMs) {
      return;
    }
    const mutations = yield* companyMutations(
      { enrollment, readCompanies: input.readCompanies, scope: input.scope },
      yield* input.readSlices,
    );
    if (mutations.length > 0) {
      yield* input.apply(mutations);
    }
  });
  yield* Effect.forEach(tuples, decideTuple, { concurrency: 1, discard: true });
});

/** A decision that records the basis a live slice has now, and no other. */
const keptWithNewBasis = (decision: SliceDecision): readonly SliceMutation[] =>
  decision.kind === 'KEEP' && decision.basisChanged ? [decision] : [];

/**
 * Keep the basis recorded on the live Guest slice of every tuple an ENROLL of the seller was ever acknowledged for
 * current at each reconciliation pass (periodic, explicit or after a Storefront Registry notice): an owner answer that
 * names another basis, or a registration the slice does not record, is recorded, so the slice's Content unit is read
 * for the registration the storefront has now. Only a live slice's basis moves: planning stays with ENROLL and
 * retiring with RETIRE, and an unavailable owner changes nothing. Each tuple commits on its own.
 */
export const maintainGuestSlices = Effect.fn('CommerceSearch.maintainGuestSlices')(function* maintain<E, R>(input: {
  readonly apply: (decisions: readonly SliceMutation[]) => Effect.Effect<void, E, R>;
  readonly deadlineMs: number;
  readonly readBasis: PlanSlicesInput<E, R>['readBasis'];
  readonly readSlices: Effect.Effect<readonly StoredSlice[], E, R>;
  readonly readTuples: Effect.Effect<readonly SliceEnrollment[], E, R>;
  readonly scope: SlicePlanningScope;
}) {
  const tuples = groupEnrollments(yield* input.readTuples, (enrollment) => enrollment).flatMap((group) =>
    group.slice(0, 1),
  );
  const keepTuple = Effect.fn('CommerceSearch.maintainTupleGuest')(function* keepTuple(enrollment: SliceEnrollment) {
    if ((yield* Clock.currentTimeMillis) >= input.deadlineMs) {
      return;
    }
    const observation = yield* input.readBasis({
      channel: 'B2C',
      languageTag: enrollment.languageTag,
      marketId: enrollment.marketId,
      storefrontAppId: enrollment.storefrontAppId,
    });
    const decisions = planEnrolledSlices({
      candidates: [{ enrollment, observation }],
      scope: input.scope,
      slices: yield* input.readSlices,
    });
    const kept = decisions.flatMap(keptWithNewBasis);
    if (kept.length > 0) {
      yield* input.apply(kept);
    }
  });
  yield* Effect.forEach(tuples, keepTuple, { concurrency: 1, discard: true });
});

/** An explicit enrollment is a hint, never a proof of eligibility or a complete seller inventory. */
export const planSlicesStep = Effect.fn('CommerceSearch.planSlicesStep')(function* plan<E, R>(
  input: PlanSlicesInput<E, R>,
) {
  const units = groupEnrollments(input.enrollments, ({ enrollment }) => enrollment);
  const planUnit = Effect.fn('CommerceSearch.planEnrollmentUnit')(function* planUnit(
    unitEntries: (typeof units)[number],
  ) {
    const enrollment = unitEntries[0]?.enrollment;
    if (enrollment === undefined) {
      return false;
    }
    const requestIds = unitEntries.map(({ requestId }) => requestId);
    const unit = Effect.gen(function* resolveUnit() {
      const observation = yield* input.readBasis({
        channel: 'B2C',
        languageTag: enrollment.languageTag,
        marketId: enrollment.marketId,
        storefrontAppId: enrollment.storefrontAppId,
      });
      if (observation.outcome === 'UNAVAILABLE') {
        return true;
      }
      const slices = yield* input.readSlices;
      const decisions = planEnrolledSlices({ candidates: [{ enrollment, observation }], scope: input.scope, slices });
      if (decisions.some(({ kind }) => kind === 'REFUSED')) {
        return true;
      }
      // The companies of the tuple are decided alongside its Guest slice but never hold the enrollment: the tuple is
      // remembered with the acknowledgement, and the reconciliation pass decides its companies again.
      const companies = yield* companyMutations(
        { enrollment, readCompanies: input.readCompanies, scope: input.scope },
        slices,
      );
      yield* input.apply([...mutationsOf(decisions), ...companies], requestIds, enrollment);
      return false;
    });
    return yield* unit;
  });
  if (units.length === 0) {
    return { pending: false };
  }
  const remaining = input.deadlineMs - (yield* Clock.currentTimeMillis);
  if (remaining <= 0) {
    return { pending: true };
  }
  const attempt = yield* Effect.forEach(units, planUnit, { concurrency: 1 }).pipe(Effect.timeoutOption(remaining));
  return { pending: Option.match(attempt, { onNone: () => true, onSome: (unresolved) => unresolved.some(Boolean) }) };
});
