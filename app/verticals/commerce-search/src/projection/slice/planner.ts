import { Schema } from 'effect';

import { DiscoverySliceCounterpartyIdSchema, canonicalSliceUuid, discoverySliceIdentity } from './identity.ts';
import type { CounterpartyDiscoverySliceKey, DiscoverySliceKey, GuestDiscoverySliceKey } from './identity.ts';

/** The verified scope of the projection work: one Tenant and one selling Legal Entity. */
export type SlicePlanningScope = Pick<GuestDiscoverySliceKey, 'sellingLegalEntityId' | 'tenantId'>;

/** An explicit tuple named by the governed action. It is a hint, not owner proof. */
export type SliceEnrollment = Pick<GuestDiscoverySliceKey, 'languageTag' | 'marketId' | 'storefrontAppId'>;

/** The exact tuple Customer Context confirmed. The Guest subject class is implied by the read. */
export type SliceBasisTuple = Omit<GuestDiscoverySliceKey, 'subjectClass'>;

/**
 * Structural view of the Customer Context `guest-discovery-slice-basis` answer for one enrollment.
 * Only an eligible basis is owner proof; the other two answers carry no tuple at all.
 */
export type SliceBasisObservation =
  | {
      readonly basis: {
        readonly basisKey: string;
        /** The Storefront Registry registration the basis names; a Content unit is read for it. */
        readonly storefrontApplicationId: string;
        readonly tuple: SliceBasisTuple;
      };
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
      readonly storefrontApplicationId: string;
    }
  | {
      readonly basisKey: string;
      readonly key: DiscoverySliceKey;
      readonly kind: 'PLAN';
      /** The retired slice of the same natural key that this plan brings back, if any. */
      readonly retiredSliceId: string | null;
      readonly storefrontApplicationId: string;
    }
  | { readonly key: DiscoverySliceKey; readonly kind: 'RETIRE'; readonly sliceId: string }
  | { readonly key: DiscoverySliceKey; readonly kind: 'UNCHANGED'; readonly reason: SliceUnchangedReason }
  | { readonly enrollment: SliceEnrollment; readonly kind: 'REFUSED'; readonly reason: SliceRefusal };

export interface SlicePlanInput {
  readonly candidates: readonly SliceCandidate[];
  readonly scope: SlicePlanningScope;
  readonly slices: readonly StoredSlice[];
}

const enrolledKey = (scope: SlicePlanningScope, enrollment: SliceEnrollment): GuestDiscoverySliceKey => ({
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
  tuple: Omit<SliceBasisTuple, 'channel'>,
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
  const { basisKey, storefrontApplicationId, tuple } = observation.basis;
  const reason = refusal(scope, enrollment, tuple);
  if (reason !== undefined) {
    return { enrollment, kind: 'REFUSED', reason };
  }
  if (stored === undefined || stored.retired) {
    return { basisKey, key, kind: 'PLAN', retiredSliceId: stored?.sliceId ?? null, storefrontApplicationId };
  }
  return {
    basisChanged: stored.basisKey !== basisKey,
    basisKey,
    key,
    kind: 'KEEP',
    sliceId: stored.sliceId,
    storefrontApplicationId,
  };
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

/** The exact B2B tuple Customer Context confirmed for a storefront slice. It names no company. */
export type CounterpartyBasisTuple = Omit<SliceBasisTuple, 'channel'> & { readonly channel: 'B2B' };

/**
 * Structural view of the Customer Context B2B slice basis answer for one enrolled tuple. Only an eligible basis is
 * owner proof that the tuple is a B2B slice; it says nothing about which companies are enrolled on it.
 */
export type CounterpartyBasisObservation =
  | {
      readonly basis: {
        readonly basisKey: string;
        readonly storefrontApplicationId: string;
        readonly tuple: CounterpartyBasisTuple;
      };
      readonly outcome: 'ELIGIBLE_PROJECTION_BASIS';
    }
  | { readonly outcome: 'NOT_APPLICABLE' }
  | { readonly outcome: 'UNAVAILABLE' };

/**
 * Structural view of the Customer Context list of Counterparties enrolled for B2B discovery on one storefront: the
 * whole set at one owner generation, every page read, or nothing. A partial list is never an observation.
 */
export type EnrolledCounterpartiesObservation =
  | {
      readonly counterpartyIds: readonly string[];
      readonly generation: string;
      readonly outcome: 'ENROLLED';
      /** Enrolled companies Search cannot key an index for, each with the named reason; none is planned. */
      readonly skipped?: readonly SkippedCounterparty[];
    }
  | { readonly outcome: 'UNAVAILABLE' };

/** An enrolled company that gets no index, and why. Its buyers are answered unavailable, never an empty result. */
export interface SkippedCounterparty {
  readonly counterpartyId: string;
  readonly reason: 'NON_CANONICAL_COUNTERPARTY_ID';
}

export interface CounterpartySlicePlanInput {
  readonly basis: CounterpartyBasisObservation;
  /** Read only for an eligible basis; null when it was not read. */
  readonly enrolled: EnrolledCounterpartiesObservation | null;
  readonly enrollment: SliceEnrollment;
  readonly scope: SlicePlanningScope;
  readonly slices: readonly StoredSlice[];
}

export type CounterpartySlicePlan =
  | { readonly decisions: readonly SliceDecision[]; readonly kind: 'DECIDED' }
  | { readonly kind: 'REFUSED'; readonly reason: SliceRefusal }
  | { readonly kind: 'UNRESOLVED'; readonly reason: 'BASIS_UNAVAILABLE' | 'ENROLMENT_UNAVAILABLE' };

const isCounterpartyId = Schema.is(DiscoverySliceCounterpartyIdSchema);

const companyKey = (
  scope: SlicePlanningScope,
  enrollment: SliceEnrollment,
  counterpartyId: CounterpartyDiscoverySliceKey['counterpartyId'],
): CounterpartyDiscoverySliceKey => ({
  channel: 'B2B',
  counterpartyId,
  languageTag: enrollment.languageTag,
  marketId: enrollment.marketId,
  sellingLegalEntityId: canonicalSliceUuid(scope.sellingLegalEntityId),
  storefrontAppId: enrollment.storefrontAppId,
  subjectClass: 'COUNTERPARTY',
  tenantId: canonicalSliceUuid(scope.tenantId),
});

/** The stored live company slices of exactly this seller and tuple, whichever company each serves. */
const liveCompanySlicesOf = (
  slices: readonly StoredSlice[],
  scope: SlicePlanningScope,
  enrollment: SliceEnrollment,
): readonly { readonly key: CounterpartyDiscoverySliceKey; readonly sliceId: string }[] =>
  slices.flatMap(({ key, retired, sliceId }) =>
    !retired &&
    key.subjectClass === 'COUNTERPARTY' &&
    sameUuid(key.tenantId, scope.tenantId) &&
    sameUuid(key.sellingLegalEntityId, scope.sellingLegalEntityId) &&
    key.storefrontAppId === enrollment.storefrontAppId &&
    key.marketId === enrollment.marketId &&
    key.languageTag === enrollment.languageTag
      ? [{ key, sliceId }]
      : [],
  );

/**
 * Decides the company slices of one enrolled B2B tuple: one slice per Counterparty Customer Context lists as enrolled,
 * never one shared by two companies and never the Guest slice.
 *
 * Customer Context decides twice. The B2B basis says whether the tuple is a B2B slice at all: NOT_APPLICABLE retires
 * every live company slice of the tuple, UNAVAILABLE proves nothing and changes nothing, and a basis for another
 * seller, Market or tuple is refused. Only for an eligible basis does the enrolled list count: each listed company
 * keeps its live slice or gets a planned one, and a live company slice whose Counterparty the complete list no longer
 * names is retired, so a company that leaves loses its index at once. An unreadable or malformed list proves nothing.
 * Guest slices and slices of other tuples are never touched.
 */
export const planCounterpartySlices = ({
  basis,
  enrolled,
  enrollment,
  scope,
  slices,
}: CounterpartySlicePlanInput): CounterpartySlicePlan => {
  const live = liveCompanySlicesOf(slices, scope, enrollment);
  if (basis.outcome === 'UNAVAILABLE') {
    return { kind: 'UNRESOLVED', reason: 'BASIS_UNAVAILABLE' };
  }
  if (basis.outcome === 'NOT_APPLICABLE') {
    return {
      decisions: live.map(({ key, sliceId }) => ({ key, kind: 'RETIRE', sliceId })),
      kind: 'DECIDED',
    };
  }
  const reason = refusal(scope, enrollment, basis.basis.tuple);
  if (reason !== undefined || basis.basis.tuple.channel !== 'B2B') {
    return { kind: 'REFUSED', reason: reason ?? 'ANOTHER_TUPLE' };
  }
  if (enrolled === null || enrolled.outcome === 'UNAVAILABLE' || !enrolled.counterpartyIds.every(isCounterpartyId)) {
    return { kind: 'UNRESOLVED', reason: 'ENROLMENT_UNAVAILABLE' };
  }
  const { basisKey, storefrontApplicationId } = basis.basis;
  const companies = [...new Set(enrolled.counterpartyIds.filter(isCounterpartyId))];
  const stored = new Map(slices.map((slice) => [discoverySliceIdentity(slice.key), slice]));
  const kept = companies.map((counterpartyId): SliceDecision => {
    const key = companyKey(scope, enrollment, counterpartyId);
    const slice = stored.get(discoverySliceIdentity(key));
    if (slice === undefined || slice.retired) {
      return { basisKey, key, kind: 'PLAN', retiredSliceId: slice?.sliceId ?? null, storefrontApplicationId };
    }
    return {
      basisChanged: slice.basisKey !== basisKey,
      basisKey,
      key,
      kind: 'KEEP',
      sliceId: slice.sliceId,
      storefrontApplicationId,
    };
  });
  const listed = new Set(companies);
  const left = live.flatMap(({ key, sliceId }): SliceDecision[] =>
    listed.has(key.counterpartyId) ? [] : [{ key, kind: 'RETIRE', sliceId }],
  );
  return { decisions: [...kept, ...left], kind: 'DECIDED' };
};
