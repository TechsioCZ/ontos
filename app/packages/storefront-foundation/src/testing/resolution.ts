import type {
  StorefrontProductAvailability,
  StorefrontProductsDetailResponse,
} from '@app/commerce-storefront-api-contracts/products';
import type { StorefrontPrice } from '@app/commerce-storefront-api-contracts/price';
import type { StorefrontContent } from '@app/commerce-storefront-api-contracts/product-content';
import type { ContentScope } from '@app/content-contracts/scope';
import { Effect, Layer, Schema } from 'effect';

import { AvailabilityFacts } from '../resolution/availability-facts.ts';
import { CategoryFacts } from '../resolution/category-facts.ts';
import type { PublicProductCategory } from '../resolution/category-facts.ts';
import { ContentFacts } from '../resolution/content-facts.ts';
import type { ContentFactsAnswer } from '../resolution/content-facts.ts';
import { DisclosureGate } from '../resolution/disclosure-gate.ts';
import { MarketFacts } from '../resolution/market-facts.ts';
import type { StorefrontMarketAnswer } from '../resolution/market-facts.ts';
import type { OwnerAnswer, OwnerFactsError, OwnerVerdict } from '../resolution/owner-answer.ts';
import { OwnerCapabilityMissingError } from '../resolution/owner-capability-missing-error.ts';
import { PriceFacts } from '../resolution/price-facts.ts';
import { ProductFacts } from '../resolution/product-facts.ts';
import { StorefrontResolutionSchema, StorefrontUrlResolution } from '../resolution/url-resolution.ts';
import type { StorefrontResolution } from '../resolution/url-resolution.ts';

const hidden = Effect.succeed({ outcome: 'NOT_DISCLOSED' } as const);

type Answer<Facts> = Effect.Effect<OwnerAnswer<Facts>, OwnerFactsError>;

/** Test doubles: each answers the one effect it was given, and "not disclosed" when given none. */
export const productFactsDouble = (answer: Answer<StorefrontProductsDetailResponse> = hidden) =>
  Layer.succeed(ProductFacts, { read: () => answer });
/** What an honest Content owner answers: a text it discloses is served from the scope asked, unless it names its own. */
export const honestContentAnswer = (
  read: ContentFactsAnswer | OwnerAnswer<StorefrontContent>,
  asked: ContentScope,
): ContentFactsAnswer => {
  if (read.outcome !== 'DISCLOSED' || 'servedScope' in read) {
    return read;
  }
  return { ...read, servedScope: asked };
};

export const contentFactsDouble = (
  answer: Effect.Effect<ContentFactsAnswer | OwnerAnswer<StorefrontContent>, OwnerFactsError> = hidden,
) =>
  Layer.succeed(ContentFacts, {
    read: ({ scope }) => answer.pipe(Effect.map((read) => honestContentAnswer(read, scope))),
  });
/** A Category owner as it is today: the public Category read does not exist, so `publicRead` fails until a test says it does. */
export const categoryFactsDouble = (
  answer: Answer<PublicProductCategory> = hidden,
  publicRead: Effect.Effect<void, OwnerFactsError> = Effect.fail(
    new OwnerCapabilityMissingError({
      capability: 'PRODUCT_CATEGORY_PUBLIC_READ',
      reason: 'no owner publishes the public Product Category read yet',
    }),
  ),
) => Layer.succeed(CategoryFacts, { publicRead, read: () => answer });
export const priceFactsDouble = (answer: Answer<StorefrontPrice> = hidden) =>
  Layer.succeed(PriceFacts, { read: () => answer });
export const marketFactsDouble = (answer: Answer<StorefrontMarketAnswer> = hidden) =>
  Layer.succeed(MarketFacts, { read: () => answer });
export const availabilityFactsDouble = (answer: Answer<StorefrontProductAvailability> = hidden) =>
  Layer.succeed(AvailabilityFacts, { read: () => answer });
export const disclosureGateDouble = (verdict: Effect.Effect<OwnerVerdict, OwnerFactsError> = hidden) =>
  Layer.succeed(DisclosureGate, { check: () => verdict });

const unknownAddress: StorefrontResolution = {
  diagnostic: { reason: 'ADDRESS_UNKNOWN' },
  publicOutcome: { outcome: 'NOT_FOUND', reason: 'UNKNOWN' },
};

/** Answers the one resolution it was given, and refuses to be built on a diagnostic its public outcome contradicts. */
export const urlResolutionDouble = (resolution: StorefrontResolution = unknownAddress) =>
  Layer.effect(
    StorefrontUrlResolution,
    Schema.decodeUnknownEffect(StorefrontResolutionSchema)(resolution).pipe(
      Effect.orDie,
      Effect.map((checked) => ({ resolve: () => Effect.succeed(checked) })),
    ),
  );
