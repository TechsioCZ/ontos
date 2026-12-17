import { OwnerVerifiableSetCompletenessEvidenceSchema } from '@app/shared-contracts';
import type { OwnerVerifiableSetCompletenessEvidence } from '@app/shared-contracts';
import { DateTime, Schema } from 'effect';
import { matchesMarketPredicate } from './eligible-market-tuples.ts';
import {
  MarketLifecycleSchema,
  MarketStoredLocaleSchema,
  SellingLegalEntityRefSchema,
  StorefrontRefSchema,
} from '../market-contracts.ts';
import { MarketRefSchema } from '../resources/market.ts';
import { MarketDefinitionRevisionRefSchema } from '../resources/market-definition-revision.ts';
import { StorefrontAssociationRefSchema } from '../resources/storefront-association.ts';

/**
 * The exact Market projection tuple of one Channel, as a discovery build asks for it. Each Channel is a read of its own
 * (Guest B2C, B2B), so a caller admitted for one never obtains the other's facts; the contract and its checks are one.
 */
export interface ProjectionMarketTupleSpec<
  Channel extends 'B2B' | 'B2C',
  Current extends string,
  NotEligible extends string,
  Unavailable extends string,
> {
  readonly channel: Channel;
  /** How the read names its audience in validation messages: `Guest` or `B2B`. */
  readonly label: string;
  readonly outcomes: {
    readonly current: Current;
    readonly notEligible: NotEligible;
    readonly unavailable: Unavailable;
  };
}

const requestedLanguageTag = Schema.String.check(
  Schema.isMinLength(2),
  Schema.isMaxLength(35),
  Schema.makeFilter((value) => {
    const message = 'Expected a canonical language tag';
    try {
      return Intl.getCanonicalLocales(value).at(0) === value ? undefined : message;
    } catch {
      return message;
    }
  }),
);
const positiveRevision = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));

const RequestFieldsSchema = Schema.Struct({
  languageTag: requestedLanguageTag,
  marketRef: MarketRefSchema,
  sellingLegalEntityRef: SellingLegalEntityRefSchema,
  storefrontRef: StorefrontRefSchema,
});
export type ProjectionMarketTupleRequest = typeof RequestFieldsSchema.Type;

/**
 * Why the owner says the tuple is not eligible. A Market that belongs to another seller, or is associated only
 * for another Channel, is deliberately indistinguishable from one that is not associated at all. Ambiguous
 * means the seller's Current associations on the Channel are not materially distinct, on the requested Market or on
 * any other one: the live admission refuses that whole set, so the build certifies nothing from it.
 */
export const ProjectionMarketTupleIneligibilitySchema = Schema.Literals([
  'ASSOCIATION_AMBIGUOUS',
  'ASSOCIATION_MISSING',
  'LOCALE_NOT_SUPPORTED',
  'MARKET_RETIRED',
  'MARKET_SUSPENDED',
]);
export type ProjectionMarketTupleIneligibility = typeof ProjectionMarketTupleIneligibilitySchema.Type;

/** Why the owner evidence at hand proves nothing about the requested tuple. Both are worth a fresh read. */
export const ProjectionMarketTupleUnavailabilitySchema = Schema.Literals([
  'OWNER_INSTANT_NOT_COVERED',
  'SNAPSHOT_NOT_FOR_REQUEST',
]);
export type ProjectionMarketTupleUnavailability = typeof ProjectionMarketTupleUnavailabilitySchema.Type;

const snapshotStamp = {
  completenessEvidence: OwnerVerifiableSetCompletenessEvidenceSchema,
  effectiveAt: Schema.DateTimeUtcFromString,
  evaluatedAt: Schema.DateTimeUtcFromString,
  nextApplicabilityBoundary: Schema.optionalKey(Schema.DateTimeUtcFromString),
};

interface SnapshotStamp {
  readonly completenessEvidence: OwnerVerifiableSetCompletenessEvidence;
  readonly effectiveAt: DateTime.Utc;
  readonly evaluatedAt: DateTime.Utc;
  readonly nextApplicabilityBoundary?: DateTime.Utc;
}

interface OwnerRef {
  readonly resourceId: string;
  readonly tenantId: string;
}

/** The Tenant, Storefront and seller a projection predicate names. */
interface PredicateSelection {
  readonly sellingLegalEntityRef: typeof SellingLegalEntityRefSchema.Type;
  readonly storefrontRef: typeof StorefrontRefSchema.Type;
}

interface AnsweredTuple {
  readonly languageTag: string;
  readonly marketRef: OwnerRef;
  readonly sellingLegalEntityRef: OwnerRef;
  readonly storefrontRef: { readonly appId: string; readonly tenantId: string };
}

const sameRef = (left: OwnerRef, right: OwnerRef): boolean =>
  left.resourceId === right.resourceId && left.tenantId === right.tenantId;

const sameInstant = (left: DateTime.Utc, right: DateTime.Utc): boolean =>
  DateTime.toEpochMillis(left) === DateTime.toEpochMillis(right);

const sameEnd = (left: DateTime.Utc | undefined, right: DateTime.Utc | undefined): boolean =>
  left === undefined || right === undefined ? left === right : sameInstant(left, right);

/** The owner observed, evaluated and bounded its answer at one instant with one exclusive end. */
const stampAtOneInstant = (stamp: SnapshotStamp): boolean =>
  sameInstant(stamp.effectiveAt, stamp.evaluatedAt) &&
  sameInstant(stamp.completenessEvidence.observedAt, stamp.effectiveAt) &&
  sameEnd(stamp.completenessEvidence.nextApplicabilityBoundary, stamp.nextApplicabilityBoundary);

const tupleAnswersRequest = (request: ProjectionMarketTupleRequest, tuple: AnsweredTuple): boolean =>
  tuple.languageTag === request.languageTag &&
  sameRef(tuple.marketRef, request.marketRef) &&
  sameRef(tuple.sellingLegalEntityRef, request.sellingLegalEntityRef) &&
  tuple.storefrontRef.appId === request.storefrontRef.appId &&
  tuple.storefrontRef.tenantId === request.storefrontRef.tenantId;

export const projectionMarketTupleContract = <
  const Channel extends 'B2B' | 'B2C',
  const Current extends string,
  const NotEligible extends string,
  const Unavailable extends string,
>({
  channel,
  label,
  outcomes,
}: ProjectionMarketTupleSpec<Channel, Current, NotEligible, Unavailable>) => {
  /** The stamp's evidence is the exact seller-restricted, no-subject predicate of the Channel at the stamp's own instant. */
  const stampAnswersPredicate = (stamp: SnapshotStamp, selection: PredicateSelection): boolean =>
    matchesMarketPredicate(stamp.completenessEvidence, {
      channel,
      effectiveAt: stamp.effectiveAt,
      sellingLegalEntityRef: selection.sellingLegalEntityRef,
      storefrontRef: selection.storefrontRef,
    });

  /**
   * One explicit projection tuple. Nothing in it is optional: the build never asks for a default.
   * It carries no instant: the instant belongs to the owner snapshot the tuple is resolved over.
   */
  const RequestSchema = RequestFieldsSchema.check(
    Schema.makeFilter(({ marketRef, sellingLegalEntityRef, storefrontRef }) =>
      marketRef.tenantId === storefrontRef.tenantId && sellingLegalEntityRef.tenantId === storefrontRef.tenantId
        ? undefined
        : `${label} projection tuple references must belong to the Storefront Tenant`,
    ),
  );

  /** The material tuple with the exact owner revisions it was established from. */
  const TupleSchema = Schema.Struct({
    associationRef: StorefrontAssociationRefSchema,
    associationRevision: positiveRevision,
    channel: Schema.Literal(channel),
    languageTag: MarketStoredLocaleSchema,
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
          : `${label} projection tuple association, revision, Market, and seller must belong to the Storefront Tenant`;
      },
    ),
  );

  /**
   * The selection the owner evaluated for a negative answer. The stamped predicate names only the Tenant,
   * Storefront and seller, so a negative proves absence only for this exact Market and canonical language.
   */
  const SelectionSchema = Schema.Struct({
    languageTag: RequestSchema.fields.languageTag,
    marketRef: RequestSchema.fields.marketRef,
  });

  /** A Current tuple is the owner's answer to the exact predicate for its own Storefront and seller. */
  const CurrentSchema = Schema.Struct({
    ...snapshotStamp,
    outcome: Schema.Literal(outcomes.current),
    tuple: TupleSchema,
  }).check(
    Schema.makeFilter((current) =>
      stampAnswersPredicate(current, current.tuple)
        ? undefined
        : `A Current ${label} projection tuple requires evidence of its exact ${label} predicate at its effective instant`,
    ),
  );

  const NotEligibleSchema = Schema.Struct({
    ...snapshotStamp,
    cause: ProjectionMarketTupleIneligibilitySchema,
    marketLifecycle: Schema.optionalKey(MarketLifecycleSchema),
    outcome: Schema.Literal(outcomes.notEligible),
    selection: SelectionSchema,
  });

  const UnavailableSchema = Schema.Struct({
    outcome: Schema.Literal(outcomes.unavailable),
    reason: ProjectionMarketTupleUnavailabilitySchema,
    retryable: Schema.Literal(true),
  });

  const OutcomeSchema = Schema.Union([CurrentSchema, NotEligibleSchema, UnavailableSchema]);

  type Outcome = typeof OutcomeSchema.Type;

  const answersRequest = (request: ProjectionMarketTupleRequest, response: Outcome): boolean => {
    if (Schema.is(UnavailableSchema)(response)) {
      return true;
    }
    return (
      stampAtOneInstant(response) &&
      stampAnswersPredicate(response, request) &&
      ('tuple' in response
        ? tupleAnswersRequest(request, response.tuple)
        : response.selection.languageTag === request.languageTag &&
          sameRef(response.selection.marketRef, request.marketRef))
    );
  };

  /**
   * One answer validated against the request it was given for. A stamped answer, Current or not eligible, is
   * evidence only when its exact predicate names the request's Tenant, Storefront slug and seller at the
   * answer's single owner instant with one consistent exclusive end; a Current tuple must also be the requested
   * Market, seller, Storefront and language, and a negative must name the requested Market and language it
   * evaluated. An unavailable answer carries no stamp and proves nothing.
   * This is local validation of a decoded pair, not an HTTP envelope.
   */
  const ExchangeSchema = Schema.Struct({
    request: RequestSchema,
    response: OutcomeSchema,
  }).check(
    Schema.makeFilter(({ request, response }) =>
      answersRequest(request, response)
        ? undefined
        : `The ${label} projection Market answer does not establish the requested tuple`,
    ),
  );

  return { ExchangeSchema, OutcomeSchema, RequestSchema, SelectionSchema, TupleSchema };
};
