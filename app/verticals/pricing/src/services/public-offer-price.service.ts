import type { ReadHandlerUnavailable } from '@app/core-runtime';
import { ProductRefSchema } from '@app/catalog-selection-contracts/resources/product';
import { ProductUnitRefSchema } from '@app/catalog-selection-contracts/resources/product-unit';
import { VariantRefSchema } from '@app/catalog-selection-contracts/resources/variant';
import type { CurrentSupportedCurrenciesResponse } from '@app/pricing-contracts/current-supported-currencies';
import {
  PRICING_CZK_PUBLICATION_PROFILE,
  multiplyPricingExactDecimals,
} from '@app/pricing-contracts/domain/exact-decimal';
import { PriceIdentityKeySchema, priceDecimalValuesEqual } from '@app/pricing-contracts/domain/price-definition';
import { PricingCommercialScopeSchema } from '@app/pricing-contracts/domain/pricing-commercial-scope';
import type {
  ExactPriceLookupFound,
  ExactPriceLookupRequest,
  ExactPriceOwnerLookupResult,
} from '@app/pricing-contracts/domain/exact-price-lookup';
import type { ScheduledQuantityTierRevision } from '@app/pricing-contracts/domain/quantity-tier';
import { roundPricingExactDecimalHalfUp } from '@app/pricing-contracts/domain/rounding-boundary';
import type {
  PublicOfferPriceCharge,
  PublicOfferPriceQuestion,
  PublicOfferPriceAnswer,
} from '@app/pricing-contracts/public-offer-price';
import { DateTime, Effect, Match, Option, Result, Schema } from 'effect';
import type {
  CommercialFeePersistence,
  ReadCurrentCommercialFeeSetPersistenceOutcome,
} from './commercial-fee-persistence.service.ts';
import type {
  QuantityTierPersistence,
  ReadCurrentQuantityTierSetPersistenceOutcome,
} from './quantity-tier-persistence.service.ts';
import { exact, publicUnitTiers, tierUnitPrice, withLineFees } from './public-price-arithmetic.ts';
import type { PublicPriceFee } from './public-price-arithmetic.ts';
import { chargesBetween } from './public-price-history.ts';
import type { PublicPriceHistory } from './public-price-history.ts';

type FoundEvidence = ExactPriceLookupFound['evidence'];

/** The facts of an exact-price lookup the public price reads. */
type ExactPriceLookup =
  | (Pick<ExactPriceLookupFound, '_tag' | 'priceRef'> & {
      readonly evidence: Pick<FoundEvidence, 'nextApplicabilityBoundary' | 'observedAt' | 'ownerRevision'>;
      readonly priceRevision: {
        readonly monetaryAmount: Pick<ExactPriceLookupFound['priceRevision']['monetaryAmount'], 'amount'>;
        readonly revisionId: string;
      };
    })
  | Pick<Exclude<ExactPriceOwnerLookupResult, ExactPriceLookupFound>, '_tag'>;

type TierSetRead =
  | {
      readonly outcome: 'QUANTITY_TIER_SET_CURRENT';
      readonly tierSet: {
        readonly completenessEvidence: { readonly nextApplicabilityBoundary?: DateTime.Utc };
        readonly currentTiers: readonly ScheduledQuantityTierRevision[];
      };
    }
  | { readonly outcome: Exclude<ReadCurrentQuantityTierSetPersistenceOutcome['outcome'], 'QUANTITY_TIER_SET_CURRENT'> };

type FeeSetRead =
  | {
      readonly feeSet: {
        readonly completenessEvidence: { readonly nextApplicabilityBoundary?: string };
        readonly fees: readonly PublicPriceFee[];
      };
      readonly outcome: 'COMMERCIAL_FEE_SET_CURRENT';
    }
  | {
      readonly outcome: Exclude<ReadCurrentCommercialFeeSetPersistenceOutcome['outcome'], 'COMMERCIAL_FEE_SET_CURRENT'>;
    };

/** The merchant's standing statement that one Price Revision is a reduced price. */
export interface PriceReductionStatement {
  readonly endsAt?: PublicOfferPriceCharge['to'] | undefined;
  readonly startsAt: PublicOfferPriceCharge['from'];
}

/** The offer and period a recorded history is asked for. */
export interface PublicPriceHistoryQuery {
  readonly channelId: string;
  readonly currencyCode: string;
  /** The period asked about, both ends included. */
  readonly from: PublicOfferPriceCharge['from'];
  readonly marketId: string;
  readonly priceId: string;
  readonly to: PublicOfferPriceCharge['to'];
  readonly variantId: string;
}

/** The Pricing-owned reads one public offer price is assembled from. */
export interface PublicOfferPriceSources {
  readonly exactLookup: (request: ExactPriceLookupRequest) => Effect.Effect<ExactPriceLookup, ReadHandlerUnavailable>;
  readonly priceHistory: (query: PublicPriceHistoryQuery) => Effect.Effect<PublicPriceHistory, ReadHandlerUnavailable>;
  /** The standing statement about one Price Revision, none when it has none or it was withdrawn. */
  readonly priceReduction: (
    priceId: string,
    priceRevisionId: string,
  ) => Effect.Effect<Option.Option<PriceReductionStatement>, ReadHandlerUnavailable>;
  readonly readFeeSet: (
    query: Parameters<CommercialFeePersistence['readCurrentSet']>[0],
  ) => Effect.Effect<FeeSetRead, ReadHandlerUnavailable>;
  readonly readTierSet: (
    query: Parameters<QuantityTierPersistence['readCurrentSet']>[0],
  ) => Effect.Effect<TierSetRead, ReadHandlerUnavailable>;
  readonly supportedCurrencies: (effectiveAt: string) => Effect.Effect<SupportedCurrencies>;
}

type SupportedCurrencies =
  | {
      readonly completenessEvidence: { readonly nextApplicabilityBoundary?: string };
      readonly outcome: 'SUPPORTED_CURRENCIES_CURRENT';
      readonly supportedCurrencies: readonly string[];
    }
  | { readonly outcome: Exclude<CurrentSupportedCurrenciesResponse['outcome'], 'SUPPORTED_CURRENCIES_CURRENT'> };

export interface PublicOfferPriceScope {
  readonly sellingLegalEntityId: string;
  readonly tenantId: string;
}

type Stated<Outcome> = Extract<PublicOfferPriceAnswer, { readonly outcome: Outcome }>;

const indeterminate = (reason: Stated<'INDETERMINATE'>['reason']): PublicOfferPriceAnswer => ({
  outcome: 'INDETERMINATE',
  reason,
});
const conflict = (reason: Stated<'CONFLICT'>['reason']): PublicOfferPriceAnswer => ({ outcome: 'CONFLICT', reason });

const noPrice = (reason: Stated<'NO_PRICE'>['reason']): PublicOfferPriceAnswer => ({ outcome: 'NO_PRICE', reason });

/** The earliest instant at which a fact this price rests on changes by the clock. */
const earliest = (boundaries: readonly (string | undefined)[]) =>
  boundaries.filter((boundary) => boundary !== undefined).toSorted()[0];

const isoBoundary = (boundary: DateTime.Utc | undefined) =>
  boundary === undefined ? undefined : DateTime.formatIso(boundary);

/** The catalog references and exact Price key of one offer, as the Price owner keys them. Fees are per Variant. */
const priceKeyOf = Effect.fnUntraced(function* priceKeyOf(
  input: PublicOfferPriceQuestion,
  scope: PublicOfferPriceScope,
) {
  const catalog = (resourceType: string, resourceId: string) => ({
    moduleId: 'commerce.catalog',
    resourceId,
    resourceType,
    tenantId: scope.tenantId,
  });
  const unitRef = yield* Schema.decodeUnknownEffect(ProductUnitRefSchema)(
    catalog('commerce.catalog.product-unit', input.unitId),
  );
  const productRef = yield* Schema.decodeUnknownEffect(ProductRefSchema)(
    catalog('commerce.catalog.product', input.productId),
  );
  const variantRef = yield* Schema.decodeUnknownEffect(VariantRefSchema)(
    catalog('commerce.catalog.variant', input.variantId),
  );
  // A pack has its own Price, keyed by that exact Package Option and content revision; a Variant's Price is not its.
  const packOf = ({ packageDefinitionId, revision }: NonNullable<PublicOfferPriceQuestion['packageOption']>) => {
    const optionRef = catalog('commerce.catalog.package-definition', packageDefinitionId);
    return { contentRevision: { resourceRef: optionRef, revision }, optionRef };
  };
  const loose = { productRef, variantRef };
  const commercialScope = yield* Schema.decodeUnknownEffect(PricingCommercialScopeSchema)({
    channelId: input.channelId,
    marketId: input.marketId,
    sellingLegalEntityId: scope.sellingLegalEntityId,
  });
  const exactKey = yield* Schema.decodeUnknownEffect(PriceIdentityKeySchema)({
    catalogSelection:
      input.packageOption === undefined ? loose : { ...loose, packageOption: packOf(input.packageOption) },
    commercialScope,
    currencyCode: input.currencyCode,
    priceGroupSelector: { kind: 'NO_GROUP' },
    unitBasis: { quantity: '1', unitRef },
  });
  return { commercialScope, exactKey, variantRef };
});

/** The period before a reduction whose lowest price is its reference. */
const REFERENCE_PERIOD_DAYS = 30;

type FoundPrice = Extract<ExactPriceLookup, { readonly _tag: 'FOUND' }>;

interface StatedReduction {
  /** The next instant at which the statement itself starts or ends. */
  readonly boundary?: PublicOfferPriceCharge['from'];
  readonly reduction?: Extract<PublicOfferPriceAnswer, { readonly outcome: 'PRICED' }>['reduction'];
}

/**
 * The declared reduction of the current Price Revision with what was charged before it. It is stated only while every
 * charge since its start equals the current amount: a later correction, Quantity Tier or fee change would otherwise
 * present another price as the reduced one. A history that cannot be read or does not cover the period states no
 * reduction and leaves the price as it is.
 */
const reductionOf = Effect.fnUntraced(function* reductionOf(
  input: PublicOfferPriceQuestion,
  price: FoundPrice,
  netAmount: string,
  effectiveAt: string,
  sources: PublicOfferPriceSources,
): Effect.fn.Return<StatedReduction> {
  const declared = yield* Effect.option(
    sources.priceReduction(price.priceRef.resourceId, price.priceRevision.revisionId),
  );
  const statement = declared.pipe(Option.flatten, Option.getOrUndefined);
  if (statement === undefined) {
    return {};
  }
  const { endsAt, startsAt } = statement;
  if (effectiveAt < startsAt) {
    return { boundary: startsAt };
  }
  if (endsAt !== undefined && endsAt <= effectiveAt) {
    return {};
  }
  const bounded = endsAt === undefined ? {} : { boundary: endsAt };
  const from = DateTime.makeUnsafe(startsAt).pipe(
    DateTime.subtract({ days: REFERENCE_PERIOD_DAYS }),
    DateTime.formatIso,
  );
  const history = yield* Effect.option(
    sources.priceHistory({
      channelId: input.channelId,
      currencyCode: input.currencyCode,
      from,
      marketId: input.marketId,
      priceId: price.priceRef.resourceId,
      to: effectiveAt,
      variantId: input.variantId,
    }),
  );
  if (Option.isNone(history)) {
    return bounded;
  }
  const chargedBetween = (since: string, until: string) =>
    Effect.option(chargesBetween(input, history.value, since, until)).pipe(
      Effect.map((charges) => charges.pipe(Option.flatten, Option.getOrUndefined)),
    );
  const since = yield* chargedBetween(startsAt, effectiveAt);
  if (since?.every((charge) => priceDecimalValuesEqual(charge.netAmount, netAmount)) !== true) {
    return bounded;
  }
  const established = yield* chargedBetween(from, startsAt);
  if (established === undefined) {
    return bounded;
  }
  const reduction = { charges: established, startedAt: startsAt };
  return { ...bounded, reduction: endsAt === undefined ? reduction : { ...reduction, endsAt } };
});

/**
 * What Pricing charges everybody for one exact offer, before Tax: the Current ungrouped Price for one Unit, the highest
 * reached Quantity Tier and the fixed fees per line, rounded as Pricing publishes a line. Anything it cannot prove is
 * stated, never replaced by a base price. No Price Group, contractual discount or promotion applies to a buyer nobody
 * has identified.
 */
export const resolvePublicOfferPrice = Effect.fn('PublicOfferPrice.resolve')(function* resolve(
  input: PublicOfferPriceQuestion,
  scope: PublicOfferPriceScope,
  effectiveAt: string,
  sources: PublicOfferPriceSources,
) {
  const supported = yield* sources.supportedCurrencies(effectiveAt);
  if (supported.outcome !== 'SUPPORTED_CURRENCIES_CURRENT') {
    return indeterminate('CURRENCY_UNVERIFIED');
  }
  if (!supported.supportedCurrencies.includes(input.currencyCode)) {
    return noPrice('CURRENCY_NOT_SUPPORTED');
  }
  // Pricing publishes rounded amounts in CZK only, so another currency has no publishable amount yet.
  if (input.currencyCode !== PRICING_CZK_PUBLICATION_PROFILE.currencyCode) {
    return indeterminate('CURRENCY_UNVERIFIED');
  }
  const { commercialScope, exactKey, variantRef } = yield* priceKeyOf(input, scope);

  const looked = yield* Effect.option(sources.exactLookup({ effectiveAt, exactKey }));
  if (Option.isNone(looked)) {
    return indeterminate('PRICE_UNVERIFIED');
  }
  const price = Match.value(looked.value).pipe(
    Match.tag('FOUND', (found) => found),
    Match.tag('ABSENT', () => noPrice('PRICE_ABSENT')),
    Match.tag('EXACT_PRICE_CONFLICT_DIAGNOSTIC', () => conflict('PRICE_CONFLICT')),
    Match.orElse(() => indeterminate('PRICE_UNVERIFIED')),
  );
  if ('outcome' in price) {
    return price;
  }

  const tiers = Option.getOrUndefined(
    yield* Effect.option(sources.readTierSet({ effectiveAt, priceRef: price.priceRef })),
  );
  if (tiers?.outcome !== 'QUANTITY_TIER_SET_CURRENT') {
    return indeterminate('QUANTITY_TIER_UNVERIFIED');
  }
  const unitPrice = tierUnitPrice(input, price.priceRevision.monetaryAmount.amount, tiers.tierSet.currentTiers);
  if (Result.isFailure(unitPrice)) {
    return unitPrice.failure === 'QUANTITY_TIER_CONFLICT'
      ? conflict(unitPrice.failure)
      : indeterminate(unitPrice.failure);
  }

  const fees = Option.getOrUndefined(
    yield* Effect.option(
      sources.readFeeSet({ commercialScope, currencyCode: input.currencyCode, effectiveAt, target: { variantRef } }),
    ),
  );
  if (fees?.outcome === 'COMMERCIAL_FEE_SET_CONFLICT') {
    return conflict('COMMERCIAL_FEE_CONFLICT');
  }
  if (fees?.outcome !== 'COMMERCIAL_FEE_SET_CURRENT') {
    return indeterminate('COMMERCIAL_FEE_UNVERIFIED');
  }
  const amount = yield* withLineFees(
    yield* multiplyPricingExactDecimals(exact(unitPrice.success), exact(input.quantity)),
    input.currencyCode,
    fees.feeSet.fees,
  );
  if (Result.isFailure(amount)) {
    return indeterminate(amount.failure);
  }

  const netAmount = roundPricingExactDecimalHalfUp(amount.success, PRICING_CZK_PUBLICATION_PROFILE.publishedScale);
  if (netAmount === undefined) {
    return indeterminate('PRICE_UNVERIFIED');
  }
  const { boundary, reduction } = yield* reductionOf(input, price, netAmount, effectiveAt, sources);
  const validUntil = earliest([
    boundary,
    supported.completenessEvidence.nextApplicabilityBoundary,
    price.evidence.nextApplicabilityBoundary,
    isoBoundary(tiers.tierSet.completenessEvidence.nextApplicabilityBoundary),
    fees.feeSet.completenessEvidence.nextApplicabilityBoundary,
  ]);
  const breaks = publicUnitTiers(input, tiers.tierSet.currentTiers, fees.feeSet.fees);
  const decision = {
    currencyCode: input.currencyCode,
    monetaryBoundary: 'PRE_TAX' as const,
    netAmount,
    observedAt: price.evidence.observedAt,
    outcome: 'PRICED' as const,
    ownerRevision: price.evidence.ownerRevision,
  };
  const priced =
    breaks === undefined
      ? decision
      : {
          ...decision,
          schedule: {
            baseNetAmount: price.priceRevision.monetaryAmount.amount,
            priceId: price.priceRef.resourceId,
            revisionId: price.priceRevision.revisionId,
            tiers: breaks,
          },
        };
  const bounded = validUntil === undefined ? priced : { ...priced, validUntil };
  const response: PublicOfferPriceAnswer = reduction === undefined ? bounded : { ...bounded, reduction };
  return response;
});
