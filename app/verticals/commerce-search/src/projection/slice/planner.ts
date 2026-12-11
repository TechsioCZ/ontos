import { Schema } from 'effect';

import { canonicalSliceUuid, discoverySliceIdentity } from './identity.ts';
import type { DiscoverySliceKey } from './identity.ts';

/** The verified scope of the projection work: one Tenant and one selling Legal Entity. */
export type SlicePlanningScope = Pick<DiscoverySliceKey, 'sellingLegalEntityId' | 'tenantId'>;

/** An explicit tuple named by the governed action. It is a hint, not owner proof. */
export type SliceEnrollment = Pick<DiscoverySliceKey, 'languageTag' | 'marketId' | 'storefrontAppId'>;

/** The exact tuple Customer Context confirmed. The Guest subject class is implied by the read. */
export type SliceBasisTuple = Omit<DiscoverySliceKey, 'subjectClass'>;

/**
 * Structural view of the Customer Context `guest-discovery-slice-basis` answer for one enrollment.
 * Only an eligible basis is owner proof; the other two answers carry no tuple at all.
 */
export type SliceBasisObservation =
  | {
      readonly basis: { readonly basisKey: string; readonly tuple: SliceBasisTuple };
      readonly outcome: 'ELIGIBLE_PROJECTION_BASIS';
    }
  | { readonly outcome: 'NOT_APPLICABLE' }
  | { readonly outcome: 'UNAVAILABLE' };

export interface SliceCandidate {
  readonly enrollment: SliceEnrollment;
  readonly observation: SliceBasisObservation;
}

/** A stored slice of the same scope. `basisKey` is null until an owner basis was recorded. */
export interface StoredSlice {
  readonly basisKey: string | null;
  readonly key: DiscoverySliceKey;
  readonly retired: boolean;
  readonly sliceId: string;
}

export const SliceRefusalSchema = Schema.Literals(['AMBIGUOUS_MARKET', 'ANOTHER_SELLER', 'ANOTHER_TUPLE']);
export type SliceRefusal = typeof SliceRefusalSchema.Type;
export const SliceUnchangedReasonSchema = Schema.Literals([
  'ALREADY_RETIRED',
  'BASIS_UNAVAILABLE',
  'CONFLICTING_BASIS',
  'NEVER_ENROLLED',
]);
export type SliceUnchangedReason = typeof SliceUnchangedReasonSchema.Type;

export type SliceDecision =
  | {
      readonly basisChanged: boolean;
      readonly basisKey: string;
      readonly key: DiscoverySliceKey;
      readonly kind: 'KEEP';
      readonly sliceId: string;
    }
  | {
      readonly basisKey: string;
      readonly key: DiscoverySliceKey;
      readonly kind: 'PLAN';
      /** The retired slice of the same natural key that this plan brings back, if any. */
      readonly retiredSliceId: string | null;
    }
  | { readonly key: DiscoverySliceKey; readonly kind: 'RETIRE'; readonly sliceId: string }
  | { readonly key: DiscoverySliceKey; readonly kind: 'UNCHANGED'; readonly reason: SliceUnchangedReason }
  | { readonly enrollment: SliceEnrollment; readonly kind: 'REFUSED'; readonly reason: SliceRefusal };

export interface SlicePlanInput {
  readonly candidates: readonly SliceCandidate[];
  readonly scope: SlicePlanningScope;
  readonly slices: readonly StoredSlice[];
}

const enrolledKey = (scope: SlicePlanningScope, enrollment: SliceEnrollment): DiscoverySliceKey => ({
  channel: 'B2C',
  languageTag: enrollment.languageTag,
  marketId: enrollment.marketId,
  sellingLegalEntityId: canonicalSliceUuid(scope.sellingLegalEntityId),
  storefrontAppId: enrollment.storefrontAppId,
  subjectClass: 'GUEST',
  tenantId: canonicalSliceUuid(scope.tenantId),
});

const sameUuid = (left: string, right: string): boolean => canonicalSliceUuid(left) === canonicalSliceUuid(right);

/** Two owner answers agree only when outcome, basis key and the whole confirmed tuple are equal. */
const sameObservation = (left: SliceBasisObservation, right: SliceBasisObservation): boolean => {
  if (left.outcome !== 'ELIGIBLE_PROJECTION_BASIS' || right.outcome !== 'ELIGIBLE_PROJECTION_BASIS') {
    return left.outcome === right.outcome;
  }
  return (
    left.basis.basisKey === right.basis.basisKey &&
    discoverySliceIdentity({ ...left.basis.tuple, subjectClass: 'GUEST' }) ===
      discoverySliceIdentity({ ...right.basis.tuple, subjectClass: 'GUEST' })
  );
};

const refusal = (
  scope: SlicePlanningScope,
  enrollment: SliceEnrollment,
  tuple: SliceBasisTuple,
): SliceRefusal | undefined => {
  if (!(sameUuid(tuple.tenantId, scope.tenantId) && sameUuid(tuple.sellingLegalEntityId, scope.sellingLegalEntityId))) {
    return 'ANOTHER_SELLER';
  }
  if (tuple.marketId !== enrollment.marketId) {
    return 'AMBIGUOUS_MARKET';
  }
  return tuple.storefrontAppId === enrollment.storefrontAppId && tuple.languageTag === enrollment.languageTag
    ? undefined
    : 'ANOTHER_TUPLE';
};

const decide = (
  scope: SlicePlanningScope,
  { enrollment, observation }: SliceCandidate,
  stored: StoredSlice | undefined,
): SliceDecision => {
  const key = enrolledKey(scope, enrollment);
  if (observation.outcome === 'UNAVAILABLE') {
    return { key, kind: 'UNCHANGED', reason: 'BASIS_UNAVAILABLE' };
  }
  if (observation.outcome === 'NOT_APPLICABLE') {
    if (stored === undefined) {
      return { key, kind: 'UNCHANGED', reason: 'NEVER_ENROLLED' };
    }
    return stored.retired
      ? { key, kind: 'UNCHANGED', reason: 'ALREADY_RETIRED' }
      : { key, kind: 'RETIRE', sliceId: stored.sliceId };
  }
  const { basisKey, tuple } = observation.basis;
  const reason = refusal(scope, enrollment, tuple);
  if (reason !== undefined) {
    return { enrollment, kind: 'REFUSED', reason };
  }
  if (stored === undefined || stored.retired) {
    return { basisKey, key, kind: 'PLAN', retiredSliceId: stored?.sliceId ?? null };
  }
  return { basisChanged: stored.basisKey !== basisKey, basisKey, key, kind: 'KEEP', sliceId: stored.sliceId };
};

/**
 * Decides what each enrolled tuple means for the stored slices of one scope.
 *
 * Enrollment only names tuples; the Customer Context build basis decides. An eligible basis keeps
 * a live slice or plans a new one, also when no customer has searched yet. `NOT_APPLICABLE`
 * retires. `UNAVAILABLE` proves nothing and changes nothing. A basis for another seller, another
 * Market or another tuple is refused instead of being adopted. Stored slices that no candidate
 * names are not touched: absence from an enrollment is not an owner answer, so it never retires.
 * A tuple named more than once is decided once. Its answers must be identical: answers that
 * disagree on outcome, basis key or tuple prove nothing about which one is current, so the tuple
 * stays unchanged until a fresh owner read, whatever the order of the candidates.
 */
export const planEnrolledSlices = ({ candidates, scope, slices }: SlicePlanInput): readonly SliceDecision[] => {
  const stored = new Map(slices.map((slice) => [discoverySliceIdentity(slice.key), slice]));
  const identities = candidates.map(({ enrollment }) => discoverySliceIdentity(enrolledKey(scope, enrollment)));
  return candidates.flatMap((candidate, index) => {
    const identity = identities[index];
    if (identity === undefined || identities.indexOf(identity) !== index) {
      return [];
    }
    const agreed = candidates.every(
      (other, position) =>
        identities[position] !== identity || sameObservation(other.observation, candidate.observation),
    );
    return [
      agreed
        ? decide(scope, candidate, stored.get(identity))
        : {
            key: enrolledKey(scope, candidate.enrollment),
            kind: 'UNCHANGED' as const,
            reason: 'CONFLICTING_BASIS' as const,
          },
    ];
  });
};
