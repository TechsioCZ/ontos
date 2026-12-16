import type { ProductRef } from '@app/catalog-selection-contracts/resources/product';
import type { VariantRef } from '@app/catalog-selection-contracts/resources/variant';
import type { StorefrontPrice } from '@app/commerce-storefront-api-contracts/price';
import { Context } from 'effect';
import type { Effect } from 'effect';

import type { OwnerAnswer, OwnerFactsError } from './owner-answer.ts';
import type { OwnerReadRequest } from './owner-read-request.ts';

export interface ExactPurchaseQuery extends OwnerReadRequest {
  readonly productRef: ProductRef;
  readonly quantity: string;
  readonly unitId: string;
  readonly variantRef: VariantRef;
}

export interface PriceFactsService {
  readonly read: (query: ExactPurchaseQuery) => Effect.Effect<OwnerAnswer<StorefrontPrice>, OwnerFactsError>;
}

/** Pricing's display price of one exact purchase; its own non-price outcomes are facts, not errors. */
export class PriceFacts extends Context.Service<PriceFacts, PriceFactsService>()(
  '@app/storefront-foundation/resolution/price-facts/PriceFacts',
) {}
