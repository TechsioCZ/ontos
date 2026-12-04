import { OwnerVerifiableSetCompletenessEvidenceSchema } from '@app/shared-contracts';
import { DateTime, Schema } from 'effect';

import {
  MarketLifecycleSchema,
  SellingLegalEntityRefSchema,
  StorefrontRefSchema,
} from '../../shared/market-contracts.ts';
import type { EligibleMarketTuple } from '../../shared/market-contracts.ts';
import type { EligibleMarketTuplesRequest } from '../../shared/apis/eligible-market-tuples.ts';
import { MarketRefSchema } from '../../shared/resources/market.ts';
import { MarketDefinitionRevisionRefSchema } from '../../shared/resources/market-definition-revision.ts';
import { StorefrontAssociationRefSchema } from '../../shared/resources/storefront-association.ts';
import { resolveCommerceMarket } from '../domain/market-resolution.ts';
import type { MarketEligibilitySnapshot } from '../domain/market-resolution.ts';

const guestProjectionChannel = 'B2C';
const currentOutcome = 'GUEST_PROJECTION_MARKET_TUPLE_CURRENT';
const notEligibleOutcome = 'GUEST_PROJECTION_MARKET_TUPLE_NOT_ELIGIBLE';
const unavailableOutcome = 'GUEST_PROJECTION_MARKET_TUPLE_UNAVAILABLE';
const noSubjectMaterial = 'none';
const liveResolvedOutcome = 'MARKET_RESOLVED';

/** The shape of one owner-stored Market locale, so a tuple can never name a tag the owner could not hold. */
const languageTag = Schema.String.check(
  Schema.isMinLength(2),
  Schema.isMaxLength(35),
  Schema.isPattern(/^[a-z]{2,3}(?:-[A-Z][A-Za-z0-9]{1,7})*$/u),
);
const positiveRevision = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));

/**
 * One explicit B2C Guest projection tuple. Nothing in it is optional: the build never asks for a default.
 * It carries no instant: the instant belongs to the owner snapshot the tuple is resolved over.
 */
export const GuestProjectionMarketTupleRequestSchema = Schema.Struct({
  languageTag,
  marketRef: MarketRefSchema,
  sellingLegalEntityRef: SellingLegalEntityRefSchema,
  storefrontRef: StorefrontRefSchema,
}).check(
  Schema.makeFilter(({ marketRef, sellingLegalEntityRef, storefrontRef }) =>
    marketRef.tenantId === storefrontRef.tenantId && sellingLegalEntityRef.tenantId === storefrontRef.tenantId
      ? undefined
      : 'Guest projection tuple references must belong to the Storefront Tenant',
  ),
);
export type GuestProjectionMarketTupleRequest = typeof GuestProjectionMarketTupleRequestSchema.Type;

/** The material tuple with the exact owner revisions it was established from. */
export const GuestProjectionMarketTupleSchema = Schema.Struct({
  associationRef: StorefrontAssociationRefSchema,
  associationRevision: positiveRevision,
  channel: Schema.Literal(guestProjectionChannel),
  languageTag,
  marketDefinitionRevisionRef: MarketDefinitionRevisionRefSchema,
  marketRef: MarketRefSchema,
  sellingLegalEntityRef: SellingLegalEntityRefSchema,
  storefrontRef: StorefrontRefSchema,
}).check(
  Schema.makeFilter(
    ({ associationRef, marketDefinitionRevisionRef, marketRef, sellingLegalEntityRef, storefrontRef }) => {
      const { tenantId } = storefrontRef;
      return associationRef.tenantId === tenantId &&
        marketDefinitionRevisionRef.tenantId === tenantId &&
        marketRef.tenantId === tenantId &&
        sellingLegalEntityRef.tenantId === tenantId
        ? undefined
        : 'Guest projection tuple association, revision, Market, and seller must belong to the Storefront Tenant';
    },
  ),
);
export type GuestProjectionMarketTuple = typeof GuestProjectionMarketTupleSchema.Type;

/**
 * Why the owner says the tuple is not eligible. A Market that belongs to another seller, or is associated only
 * for another Channel, is deliberately indistinguishable from one that is not associated at all. Ambiguous
 * means the seller's Current B2C associations are not materially distinct, on the requested Market or on any
 * other one: the live Guest admission refuses that whole set, so the build certifies nothing from it.
 */
export const GuestProjectionMarketTupleIneligibilitySchema = Schema.Literals([
  'ASSOCIATION_AMBIGUOUS',
  'ASSOCIATION_MISSING',
  'LOCALE_NOT_SUPPORTED',
  'MARKET_RETIRED',
  'MARKET_SUSPENDED',
]);
export type GuestProjectionMarketTupleIneligibility = typeof GuestProjectionMarketTupleIneligibilitySchema.Type;

/** Why the owner evidence at hand proves nothing about the requested tuple. Both are worth a fresh read. */
export const GuestProjectionMarketTupleUnavailabilitySchema = Schema.Literals([
  'OWNER_INSTANT_NOT_COVERED',
  'SNAPSHOT_NOT_FOR_REQUEST',
]);
export type GuestProjectionMarketTupleUnavailability = typeof GuestProjectionMarketTupleUnavailabilitySchema.Type;

const snapshotStamp = {
  completenessEvidence: OwnerVerifiableSetCompletenessEvidenceSchema,
  effectiveAt: Schema.DateTimeUtcFromString,
  evaluatedAt: Schema.DateTimeUtcFromString,
  nextApplicabilityBoundary: Schema.optionalKey(Schema.DateTimeUtcFromString),
};

export const GuestProjectionMarketTupleOutcomeSchema = Schema.Union([
  Schema.Struct({
    ...snapshotStamp,
    outcome: Schema.Literal(currentOutcome),
    tuple: GuestProjectionMarketTupleSchema,
  }),
  Schema.Struct({
    ...snapshotStamp,
    cause: GuestProjectionMarketTupleIneligibilitySchema,
    marketLifecycle: Schema.optionalKey(MarketLifecycleSchema),
    outcome: Schema.Literal(notEligibleOutcome),
  }),
  Schema.Struct({
    outcome: Schema.Literal(unavailableOutcome),
    reason: GuestProjectionMarketTupleUnavailabilitySchema,
    retryable: Schema.Literal(true),
  }),
]);
export type GuestProjectionMarketTupleOutcome = typeof GuestProjectionMarketTupleOutcomeSchema.Type;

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
  channel: guestProjectionChannel,
  effectiveAt: ownerInstant,
  sellingLegalEntityRestriction: sellingLegalEntityRef,
  storefrontRef,
});
/**
 * The predicate reference the owner stamps on a snapshot that answers exactly this request: Tenant, Storefront,
 * B2C, the instant, the seller restriction, and no purchasing subject of any kind.
 */
const guestPredicateRef = (request: GuestProjectionMarketTupleRequest, ownerInstant: DateTime.Utc): string =>
  [
    'market-eligibility:v1',
    request.storefrontRef.tenantId,
    request.storefrontRef.appId,
    guestProjectionChannel,
    DateTime.formatIso(ownerInstant),
    request.sellingLegalEntityRef.resourceId,
    'guest-or-unrestricted',
    noSubjectMaterial,
    noSubjectMaterial,
  ].join(':');

/** Whether the owner attests that this snapshot answers the request's own Guest predicate, and nothing else. */
const answersRequest = (request: GuestProjectionMarketTupleRequest, snapshot: MarketEligibilitySnapshot): boolean => {
  const { scope } = snapshot.completenessEvidence;
  return (
    snapshot.subjectRestrictionStatus !== 'DENIED' &&
    scope.kind === 'EXACT_PREDICATE' &&
    scope.predicateRef === guestPredicateRef(request, snapshot.effectiveAt)
  );
};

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

const notEligible = (
  stamp: SnapshotStamp,
  cause: GuestProjectionMarketTupleIneligibility,
): GuestProjectionMarketTupleOutcome => ({ ...stamp, cause, outcome: notEligibleOutcome });

const inactive = (
  stamp: SnapshotStamp,
  marketLifecycle: 'RETIRED' | 'SUSPENDED',
): GuestProjectionMarketTupleOutcome => ({
  ...stamp,
  cause: marketLifecycle === 'RETIRED' ? 'MARKET_RETIRED' : 'MARKET_SUSPENDED',
  marketLifecycle,
  outcome: notEligibleOutcome,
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
    channel: guestProjectionChannel,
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
      tuple.channel === guestProjectionChannel &&
      sameRef(tuple.marketRef, request.marketRef) &&
      sameRef(tuple.sellingLegalEntityRef, request.sellingLegalEntityRef),
  );
  const [association] = requested;
  if (association === undefined) {
    return notEligible(stamp, 'ASSOCIATION_MISSING');
  }
  const notActive = requested.map(({ lifecycle }) => lifecycle).find((lifecycle) => lifecycle !== 'ACTIVE');
  return notActive === undefined ? notEligible(stamp, 'ASSOCIATION_AMBIGUOUS') : inactive(stamp, notActive);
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
    : notEligible(stamp, 'LOCALE_NOT_SUPPORTED');
};
