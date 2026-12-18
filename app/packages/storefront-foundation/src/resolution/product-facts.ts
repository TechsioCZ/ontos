import type { ProductRef } from '@app/catalog-selection-contracts/resources/product';
import type { StorefrontProductsDetailResponse } from '@app/commerce-storefront-api-contracts/products';
import { Context } from 'effect';
import type { Effect } from 'effect';

import type { OwnerAnswer, OwnerFactsError } from './owner-answer.ts';
import type { OwnerReadRequest } from './owner-read-request.ts';

export interface ProductFactsQuery extends OwnerReadRequest {
  readonly productRef: ProductRef;
}

export interface ProductFactsService {
  readonly read: (
    query: ProductFactsQuery,
  ) => Effect.Effect<OwnerAnswer<StorefrontProductsDetailResponse>, OwnerFactsError>;
}

/** What Catalog publishes about one Product in the language of the request. */
export class ProductFacts extends Context.Service<ProductFacts, ProductFactsService>()(
  '@app/storefront-foundation/resolution/product-facts/ProductFacts',
) {}
