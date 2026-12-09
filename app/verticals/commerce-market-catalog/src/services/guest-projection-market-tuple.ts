import { DateTime } from 'effect';

import { guestMarketChannel, matchesGuestMarketPredicate } from '../../shared/apis/eligible-market-tuples.ts';
import type { EligibleMarketTuplesRequest } from '../../shared/apis/eligible-market-tuples.ts';
import type {
  GuestProjectionMarketTupleIneligibility,
  GuestProjectionMarketTupleOutcome,
  GuestProjectionMarketTupleRequest,
  GuestProjectionMarketTupleUnavailability,
} from '../../shared/apis/guest-projection-market-tuple.ts';
import type { EligibleMarketTuple } from '../../shared/market-contracts.ts';
import { resolveCommerceMarket } from '../domain/market-resolution.ts';
import type { MarketEligibilitySnapshot } from '../domain/market-resolution.ts';

const currentOutcome = 'GUEST_PROJECTION_MARKET_TUPLE_CURRENT';
const notEligibleOutcome = 'GUEST_PROJECTION_MARKET_TUPLE_NOT_ELIGIBLE';
const unavailableOutcome = 'GUEST_PROJECTION_MARKET_TUPLE_UNAVAILABLE';
const liveResolvedOutcome = 'MARKET_RESOLVED';

const databaseStatement = 'DATABASE_STATEMENT';

/** Only the atomic projection adapter may attest this time basis. */
export interface GuestProjectionMarketSnapshot extends MarketEligibilitySnapshot {
  readonly timeBasis: typeof databaseStatement;
}

type ProjectionSnapshotInput =
  | GuestProjectionMarketSnapshot
  | (MarketEligibilitySnapshot & { readonly timeBasis?: never });

interface OwnerRef {
  readonly resourceId: string;
  readonly tenantId: string;
}

interface SnapshotStamp {
  readonly completenessEvidence: MarketEligibilitySnapshot['completenessEvidence'];
  readonly effectiveAt: DateTime.Utc;
  readonly evaluatedAt: DateTime.Utc;
  readonly nextApplicabilityBoundary?: DateTime.Utc;
}

const sameRef = (left: OwnerRef, right: OwnerRef): boolean =>
  left.resourceId === right.resourceId && left.tenantId === right.tenantId;

/**
 * Replays the live predicate at the already established owner instant, never to load a projection snapshot.
 * Live Guest admission uses the B2C associations of the Storefront for the requested seller only, with no
 * purchasing subject. Sharing it is what makes the build and the live read hash the same owner rows and see
 * the same boundaries; another seller's rows never enter the answer.
 */
export const guestProjectionMarketSnapshotRequest = (
  { sellingLegalEntityRef, storefrontRef }: GuestProjectionMarketTupleRequest,
  ownerInstant: DateTime.Utc,
): EligibleMarketTuplesRequest => ({
  channel: guestMarketChannel,
  effectiveAt: ownerInstant,
  sellingLegalEntityRestriction: sellingLegalEntityRef,
  storefrontRef,
});
const answersRequest = (request: GuestProjectionMarketTupleRequest, snapshot: MarketEligibilitySnapshot): boolean =>
  snapshot.subjectRestrictionStatus !== 'DENIED' &&
  matchesGuestMarketPredicate(snapshot.completenessEvidence, { ...request, effectiveAt: snapshot.effectiveAt });

/**
 * The atomic adapter selects and observes facts in one database statement at T. Equal decoded timestamps
 * alone cannot prove atomicity. Both copies of the optional exclusive end must agree and be after T.
 */
const coveredStamp = (snapshot: ProjectionSnapshotInput): SnapshotStamp | undefined => {
  const observed = DateTime.toEpochMillis(snapshot.evaluatedAt);
  const { completenessEvidence, nextApplicabilityBoundary } = snapshot;
  const end = nextApplicabilityBoundary?.pipe(DateTime.toEpochMillis);
  if (
    snapshot.timeBasis !== databaseStatement ||
    DateTime.toEpochMillis(snapshot.effectiveAt) !== observed ||
    DateTime.toEpochMillis(completenessEvidence.observedAt) !== observed ||
    completenessEvidence.nextApplicabilityBoundary?.pipe(DateTime.toEpochMillis) !== end ||
    (end !== undefined && end <= observed)
  ) {
    return undefined;
  }
  const base = {
    completenessEvidence,
    effectiveAt: snapshot.effectiveAt,
    evaluatedAt: snapshot.evaluatedAt,
  };
  return nextApplicabilityBoundary === undefined ? base : { ...base, nextApplicabilityBoundary };
};

const unavailable = (reason: GuestProjectionMarketTupleUnavailability): GuestProjectionMarketTupleOutcome => ({
  outcome: unavailableOutcome,
  reason,
  retryable: true,
});

type NotEligibleOutcome = Extract<GuestProjectionMarketTupleOutcome, { readonly outcome: typeof notEligibleOutcome }>;

/** A negative names the selection the owner evaluated, so it can never stand for another Market or language. */
const notEligible = (
  { languageTag, marketRef }: GuestProjectionMarketTupleRequest,
  stamp: SnapshotStamp,
  cause: GuestProjectionMarketTupleIneligibility,
): NotEligibleOutcome => ({
  ...stamp,
  cause,
  outcome: notEligibleOutcome,
  selection: { languageTag, marketRef },
});

const inactive = (
  request: GuestProjectionMarketTupleRequest,
  stamp: SnapshotStamp,
  marketLifecycle: 'RETIRED' | 'SUSPENDED',
): NotEligibleOutcome => ({
  ...notEligible(request, stamp, marketLifecycle === 'RETIRED' ? 'MARKET_RETIRED' : 'MARKET_SUSPENDED'),
  marketLifecycle,
});

const current = (
  request: GuestProjectionMarketTupleRequest,
  stamp: SnapshotStamp,
  tuple: EligibleMarketTuple,
): GuestProjectionMarketTupleOutcome => ({
  ...stamp,
  outcome: currentOutcome,
  tuple: {
    associationRef: tuple.associationRef,
    associationRevision: tuple.associationRevision,
    channel: guestMarketChannel,
    languageTag: request.languageTag,
    marketDefinitionRevisionRef: tuple.marketDefinitionRevisionRef,
    marketRef: tuple.marketRef,
    sellingLegalEntityRef: tuple.sellingLegalEntityRef,
    // The owner predicate reference attested this exact Storefront before any fact was read.
    storefrontRef: request.storefrontRef,
  },
});

/**
 * The live Guest admission's own decision for this explicit selection over the same snapshot. Its consistency
 * rule covers every Current B2C association of the seller, not only the requested Market, and an explicit
 * selection never falls back to a sole-eligible or first-eligible Market.
 */
const liveSelection = (
  request: GuestProjectionMarketTupleRequest,
  snapshot: MarketEligibilitySnapshot,
): EligibleMarketTuple | undefined => {
  const live = resolveCommerceMarket({
    request: {
      ...guestProjectionMarketSnapshotRequest(request, snapshot.effectiveAt),
      explicitSelection: { marketRef: request.marketRef, sellingLegalEntityRef: request.sellingLegalEntityRef },
    },
    snapshot,
  });
  return live.outcome === liveResolvedOutcome ? live.selectedTuple : undefined;
};

/** Why the live admission refused the requested tuple, told from the requested Market's own associations. */
const refused = (
  request: GuestProjectionMarketTupleRequest,
  stamp: SnapshotStamp,
  snapshot: MarketEligibilitySnapshot,
): GuestProjectionMarketTupleOutcome => {
  const requested = snapshot.facts.filter(
    ({ tuple }) =>
      tuple.channel === guestMarketChannel &&
      sameRef(tuple.marketRef, request.marketRef) &&
      sameRef(tuple.sellingLegalEntityRef, request.sellingLegalEntityRef),
  );
  const [association] = requested;
  if (association === undefined) {
    return notEligible(request, stamp, 'ASSOCIATION_MISSING');
  }
  const notActive = requested.map(({ lifecycle }) => lifecycle).find((lifecycle) => lifecycle !== 'ACTIVE');
  return notActive === undefined
    ? notEligible(request, stamp, 'ASSOCIATION_AMBIGUOUS')
    : inactive(request, stamp, notActive);
};

/**
 * Resolves exactly the requested tuple over one owner snapshot. The snapshot must be the owner's answer to
 * this request's own Guest predicate at a single atomic database instant; otherwise nothing is proven and
 * the outcome is unavailable. The tuple is current only when the live Guest admission resolves the same
 * explicit selection from the same snapshot and the Market supports the exact language tag, so the build
 * never certifies a tuple the live read would refuse. There is no sole-eligible or first-eligible default.
 */
export const resolveGuestProjectionMarketTuple = (
  request: GuestProjectionMarketTupleRequest,
  snapshot: ProjectionSnapshotInput,
): GuestProjectionMarketTupleOutcome => {
  const stamp = coveredStamp(snapshot);
  if (stamp === undefined) {
    return unavailable('OWNER_INSTANT_NOT_COVERED');
  }
  if (!answersRequest(request, snapshot)) {
    return unavailable('SNAPSHOT_NOT_FOR_REQUEST');
  }
  const selected = liveSelection(request, snapshot);
  if (selected === undefined) {
    return refused(request, stamp, snapshot);
  }
  return selected.supportedLocales.includes(request.languageTag)
    ? current(request, stamp, selected)
    : notEligible(request, stamp, 'LOCALE_NOT_SUPPORTED');
};
