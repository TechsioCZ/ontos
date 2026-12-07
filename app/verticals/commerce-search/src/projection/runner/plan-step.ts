import type { GuestDiscoverySliceBasisRequest } from '@app/commerce-customer-context-contracts/guest-discovery-slice-basis';
import { Clock, Effect, Option } from 'effect';

import { planEnrolledSlices } from '../slice/planner.ts';
import type {
  SliceBasisObservation,
  SliceDecision,
  SliceEnrollment,
  SlicePlanningScope,
  StoredSlice,
} from '../slice/planner.ts';

type SliceMutation = Extract<SliceDecision, { kind: 'KEEP' | 'PLAN' | 'RETIRE' }>;

interface PlanSlicesInput<E, R> {
  /** Persist only these exact-slice decisions, fenced by the current runner lease. */
  readonly apply: (decisions: readonly SliceMutation[], requestIds: readonly string[]) => Effect.Effect<void, E, R>;
  readonly deadlineMs: number;
  readonly enrollments: readonly { enrollment: SliceEnrollment; requestId: string }[];
  readonly readBasis: (request: GuestDiscoverySliceBasisRequest) => Effect.Effect<SliceBasisObservation, E, R>;
  readonly readSlices: Effect.Effect<readonly StoredSlice[], E, R>;
  readonly scope: SlicePlanningScope;
}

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
      const mutations = decisions.flatMap((decision) =>
        decision.kind === 'PLAN' || decision.kind === 'RETIRE' || (decision.kind === 'KEEP' && decision.basisChanged)
          ? [decision]
          : [],
      );
      yield* input.apply(mutations, requestIds);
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
