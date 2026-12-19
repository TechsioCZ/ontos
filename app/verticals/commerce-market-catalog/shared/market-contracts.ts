import { DateTime, Schema } from 'effect';

import {
  boundedText,
  positiveRevision,
  EligibleMarketTupleSchema,
  MarketChannelSchema,
  MarketSupportedLocalesSchema,
  SellingLegalEntityRefSchema,
  StorefrontRefSchema,
} from '@app/commerce-market-catalog-contracts/market-resolution';
import { OwnerVerifiableSetCompletenessEvidenceSchema } from '@app/shared-contracts';

import { MarketRefSchema } from './resources/market.ts';
import { MarketDefinitionRevisionRefSchema } from './resources/market-definition-revision.ts';
import { StorefrontAssociationRefSchema } from './resources/storefront-association.ts';

export {
  EligibleMarketTupleSchema,
  MarketChannelSchema,
  MarketResolutionOutcomeSchema,
  MarketStoredLocaleSchema,
  MarketSupportedLocalesSchema,
  PurchasingSubjectRefSchema,
  SafeSubjectRestrictionEvidenceSchema,
  SellingLegalEntityRefSchema,
  StorefrontRefSchema,
} from '@app/commerce-market-catalog-contracts/market-resolution';
export type {
  EligibleMarketTuple,
  MarketResolutionOutcome,
} from '@app/commerce-market-catalog-contracts/market-resolution';

const shortCode = Schema.String.check(
  Schema.isMinLength(2),
  Schema.isMaxLength(64),
  Schema.isPattern(/^[A-Z0-9][A-Z0-9_-]*$/u),
);
export const MarketLifecycleSchema = Schema.Literals(['ACTIVE', 'SUSPENDED', 'RETIRED']);
export type MarketLifecycle = typeof MarketLifecycleSchema.Type;

export const InitialMarketLifecycleSchema = Schema.Literals(['ACTIVE', 'SUSPENDED']);

export const EffectivePeriodSchema = Schema.Struct({
  endsAt: Schema.optionalKey(Schema.DateTimeUtcFromString),
  startsAt: Schema.DateTimeUtcFromString,
}).check(
  Schema.makeFilter(({ endsAt, startsAt }) =>
    endsAt === undefined || DateTime.toEpochMillis(endsAt) > DateTime.toEpochMillis(startsAt)
      ? undefined
      : { issue: 'endsAt must be later than startsAt', path: ['endsAt'] },
  ),
);
export type EffectivePeriod = typeof EffectivePeriodSchema.Type;

/** A COUNTRY is an ISO 3166-1 alpha-2 code; a REGION's countries are defined in `@app/commerce-storefront-api-contracts/jurisdiction-regions`. */
export const JurisdictionRefSchema = Schema.Struct({
  code: Schema.String.check(Schema.isMinLength(2), Schema.isMaxLength(40), Schema.isTrimmed()),
  kind: Schema.Literals(['COUNTRY', 'REGION', 'JURISDICTION']),
});

const uniqueValues = <A>(values: readonly A[]) =>
  new Set(values).size === values.length ? undefined : 'values must be unique';
const channels = Schema.Array(MarketChannelSchema).check(Schema.isMinLength(1), Schema.makeFilter(uniqueValues));
const jurisdictions = Schema.Array(JurisdictionRefSchema).check(Schema.isMinLength(1));
export const MarketDefinitionSchema = Schema.Struct({
  channels,
  definitionRevisionRef: MarketDefinitionRevisionRefSchema,
  effectivePeriod: EffectivePeriodSchema,
  jurisdictions,
  lifecycle: MarketLifecycleSchema,
  marketCode: shortCode,
  marketRef: MarketRefSchema,
  previousDefinitionRevisionRef: Schema.optionalKey(MarketDefinitionRevisionRefSchema),
  purpose: boundedText,
  revision: positiveRevision,
  sellingLegalEntityRef: SellingLegalEntityRefSchema,
  supportedLocales: MarketSupportedLocalesSchema,
}).check(
  Schema.makeFilter(({ definitionRevisionRef, marketRef, previousDefinitionRevisionRef, sellingLegalEntityRef }) =>
    marketRef.tenantId === sellingLegalEntityRef.tenantId &&
    definitionRevisionRef.tenantId === marketRef.tenantId &&
    (previousDefinitionRevisionRef === undefined || previousDefinitionRevisionRef.tenantId === marketRef.tenantId)
      ? undefined
      : 'Market, revisions, and Selling Legal Entity must belong to the same Tenant',
  ),
);

export const AssociationProvenanceSchema = Schema.Struct({
  kind: Schema.Literals(['CONFIGURATION_ACTION', 'MIGRATION', 'ROLLBACK']),
  reference: boundedText,
});

export const StorefrontAssociationDefinitionSchema = Schema.Struct({
  associationRef: StorefrontAssociationRefSchema,
  channel: MarketChannelSchema,
  effectivePeriod: EffectivePeriodSchema,
  marketDefinitionRevisionRef: MarketDefinitionRevisionRefSchema,
  marketRef: MarketRefSchema,
  previousAssociationRevision: Schema.optionalKey(positiveRevision),
  provenance: AssociationProvenanceSchema,
  revision: positiveRevision,
  sellingLegalEntityRef: SellingLegalEntityRefSchema,
  storefrontRef: StorefrontRefSchema,
}).check(
  Schema.makeFilter(
    ({ associationRef, marketDefinitionRevisionRef, marketRef, sellingLegalEntityRef, storefrontRef }) => {
      const { tenantId } = marketRef;
      return associationRef.tenantId === tenantId &&
        marketDefinitionRevisionRef.tenantId === tenantId &&
        sellingLegalEntityRef.tenantId === tenantId &&
        storefrontRef.tenantId === tenantId
        ? undefined
        : 'Association, Market revision, Market, seller, and Storefront must belong to the same Tenant';
    },
  ),
);

/**
 * What the Market of an eligible tuple is now, from the definition revision the tuple names: its code, its supported
 * locales (the primary one first), its lifecycle and the interval in which the tuple holds for the storefront (the
 * latest start and the earliest end of its association, definition revision and lifecycle period).
 */
export const EligibleMarketSchema = Schema.Struct({
  lifecycle: MarketLifecycleSchema,
  marketCode: shortCode,
  marketRef: MarketRefSchema,
  supportedLocales: MarketSupportedLocalesSchema,
  validity: Schema.Struct({
    from: Schema.DateTimeUtcFromString,
    until: Schema.optionalKey(Schema.DateTimeUtcFromString),
  }),
});
export type EligibleMarket = typeof EligibleMarketSchema.Type;

export const EligibleMarketTupleSetSchema = Schema.Struct({
  completenessEvidence: OwnerVerifiableSetCompletenessEvidenceSchema,
  effectiveAt: Schema.DateTimeUtcFromString,
  evaluatedAt: Schema.DateTimeUtcFromString,
  /**
   * Present only for a seller-restricted question without a purchasing subject (the `guest-or-unrestricted`
   * predicate), on B2C or B2B: true when that predicate held unchanged from `effectiveAt` through the observation.
   */
  guestPredicateCoveredToObservation: Schema.optionalKey(Schema.Boolean),
  /** The Market of each tuple once, as its definition revision states it. */
  markets: Schema.optionalKey(Schema.Array(EligibleMarketSchema)),
  nextApplicabilityBoundary: Schema.optionalKey(Schema.DateTimeUtcFromString),
  outcome: Schema.Literal('ELIGIBLE_MARKET_TUPLES'),
  tuples: Schema.Array(EligibleMarketTupleSchema),
});
export type EligibleMarketTupleSet = typeof EligibleMarketTupleSetSchema.Type;
