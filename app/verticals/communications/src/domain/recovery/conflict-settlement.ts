import { Option } from 'effect';

import { effectAfterObservations, submissionFactOfAttempt } from '../history/delivery-result.ts';
import type { AttemptState, ObservationKind } from '../history/vocabulary.ts';

/**
 * Which stored observation may settle one conflict of provider evidence (#1654). A later reconciliation settles it only when it
 * is QUALIFIED and DECIDES the disputed fact; any other conflict stays unresolved and keeps blocking:
 *
 * - qualified: a RECONCILIATION of the same attempt that no unresolved conflict disputes itself;
 * - decides: it proves the very fact that is disputed. Only an acceptance and a non-acceptance can rest on a reconciliation, so
 *   a disputed delivery or bounce is never decided; and the opposite proof, or one on an attempt whose evidence contradicts
 *   itself, decides nothing.
 *
 * The conflict keeps only a fingerprint of the disputing content, so which detail differs is not known: the rule is about the
 * fact, never about a detail of it. That the basis was recorded at or after the conflict is the resolving routine's own check.
 */

interface DisputedConflict {
  readonly attemptId: string;
  readonly kind: ObservationKind;
  readonly observationId: string;
  readonly resolvedAt?: unknown;
}

interface SettlementFacts<Observation> {
  readonly attempts: readonly {
    readonly attemptId: string;
    readonly reason?: string | undefined;
    readonly state: AttemptState;
  }[];
  readonly conflicts: readonly DisputedConflict[];
  /** Oldest first by this owner's own recorded order. */
  readonly observations: readonly Observation[];
}

/** The latest observation that may settle `conflict`; none keeps it unresolved. */
export const settlingObservationOf = <
  Observation extends {
    readonly attemptId: string;
    readonly basis?: 'PROVIDER_EVENT' | 'RECONCILIATION' | undefined;
    readonly kind: ObservationKind;
    readonly observationId: string;
  },
>(
  facts: SettlementFacts<Observation>,
  conflict: DisputedConflict,
): Option.Option<Observation> => {
  const ofAttempt = facts.observations.filter(({ attemptId }) => attemptId === conflict.attemptId);
  const contradicted = facts.attempts.some(
    ({ attemptId, reason, state }) =>
      attemptId === conflict.attemptId &&
      effectAfterObservations(
        submissionFactOfAttempt(state, reason).effect,
        ofAttempt.map(({ kind }) => kind),
      ) === 'CONTRADICTORY',
  );
  if (contradicted) {
    return Option.none();
  }
  const disputed = new Set(
    facts.conflicts.flatMap(({ observationId, resolvedAt }) => (resolvedAt === undefined ? [observationId] : [])),
  );
  return Option.fromNullishOr(
    ofAttempt.findLast(
      ({ basis, kind, observationId }) =>
        basis === 'RECONCILIATION' && kind === conflict.kind && !disputed.has(observationId),
    ),
  );
};
