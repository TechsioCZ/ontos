import type { ProductRef } from '@app/catalog-selection-contracts/resources/product';
import type { VariantRef } from '@app/catalog-selection-contracts/resources/variant';
import type { StorefrontProductAvailability } from '@app/commerce-storefront-api-contracts/products';
import { Context } from 'effect';
import type { Effect } from 'effect';

import type { OwnerAnswer, OwnerFactsError } from './owner-answer.ts';
import type { OwnerReadRequest } from './owner-read-request.ts';

export interface AvailabilityQuery extends OwnerReadRequest {
  readonly productRef: ProductRef;
  readonly quantity: string;
  readonly unitId: string;
  readonly variantRef: VariantRef;
}

export interface AvailabilityFactsService {
  readonly read: (
    query: AvailabilityQuery,
  ) => Effect.Effect<OwnerAnswer<StorefrontProductAvailability>, OwnerFactsError>;
}

/** The informational availability of one exact purchase; it reserves nothing. */
export class AvailabilityFacts extends Context.Service<AvailabilityFacts, AvailabilityFactsService>()(
  '@app/storefront-foundation/resolution/availability-facts/AvailabilityFacts',
) {}
