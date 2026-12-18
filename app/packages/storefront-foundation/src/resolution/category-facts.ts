import type { ProductCategoryRef } from '@app/content-contracts/subject';
import { Context } from 'effect';
import type { Effect } from 'effect';

import type { OwnerAnswer, OwnerFactsError } from './owner-answer.ts';
import type { OwnerReadRequest } from './owner-read-request.ts';

/**
 * The public facts of one Product Category. The answer names the Category and the language it is in, so it is checked
 * against what was asked, as a Product and a Content answer are.
 */
export interface PublicProductCategory {
  readonly categoryId: string;
  /** The language of `name`: the language of the request, never a fallback. */
  readonly language: string;
  readonly name: string;
}

export interface CategoryFactsQuery extends OwnerReadRequest {
  readonly categoryRef: ProductCategoryRef;
}

export interface CategoryFactsService {
  /**
   * Whether a public Category read exists at all. It asks about the read and about no Category, so its answer tells
   * nothing of one. While no owner publishes the read it fails with `OwnerCapabilityMissingError`
   * (`PRODUCT_CATEGORY_PUBLIC_READ`), and every Category is then blocked on that capability and never masked.
   */
  readonly publicRead: Effect.Effect<void, OwnerFactsError>;
  readonly read: (query: CategoryFactsQuery) => Effect.Effect<OwnerAnswer<PublicProductCategory>, OwnerFactsError>;
}

/**
 * Public facts of one Product Category. No owner publishes them yet, so a real adapter fails `publicRead` and `read`
 * with the missing capability, and its disclosure gate answers a Category the same way, never `NOT_DISCLOSED` for a
 * Category it cannot tell about.
 */
export class CategoryFacts extends Context.Service<CategoryFacts, CategoryFactsService>()(
  '@app/storefront-foundation/resolution/category-facts/CategoryFacts',
) {}
