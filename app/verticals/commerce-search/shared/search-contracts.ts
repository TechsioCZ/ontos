import { representationResourceKey } from '@app/core-runtime/search/representations/contracts';
import { Schema } from 'effect';

import { CommerceSearchInvalid } from './domain/invalid.ts';
import { CommerceSearchUnavailable } from './domain/unavailable.ts';

import {
  CommerceSearchCategoryHitSchema,
  CommerceSearchContentHitSchema,
  CommerceSearchProductHitSchema,
} from './domain/identity.ts';

// Request data never selects Tenant, module, index, customer identity, permission or actual locale.
export const CommerceSearchRequestSchema = Schema.Struct({
  query: Schema.String,
});
export type CommerceSearchRequest = typeof CommerceSearchRequestSchema.Type;

export { CommerceSearchInvalid } from './domain/invalid.ts';
export { CommerceSearchUnavailable } from './domain/unavailable.ts';

export const decodeCommerceSearchRequest = Schema.decodeUnknownEffect(CommerceSearchRequestSchema, {
  onExcessProperty: 'error',
});

export const CommerceSearchProductsSchema = Schema.Struct({
  hits: Schema.Array(CommerceSearchProductHitSchema).check(
    Schema.makeFilter((hits) => {
      const identities = hits.map(({ identity: { productRef } }) => representationResourceKey(productRef));
      return new Set(identities).size === identities.length || 'A Product ResourceRef may appear only once';
    }),
  ),
  state: Schema.Literal('ready'),
});
export type CommerceSearchProducts = typeof CommerceSearchProductsSchema.Type;

const disabled = Schema.Struct({ state: Schema.Literal('disabled') });

export const CommerceSearchCategoriesSchema = Schema.Union([
  Schema.Struct({
    hits: Schema.Array(CommerceSearchCategoryHitSchema),
    state: Schema.Literal('ready'),
  }),
  disabled,
]);
export type CommerceSearchCategories = typeof CommerceSearchCategoriesSchema.Type;

export const CommerceSearchContentSchema = Schema.Union([
  Schema.Struct({
    hits: Schema.Array(CommerceSearchContentHitSchema),
    state: Schema.Literal('ready'),
  }),
  disabled,
]);
export type CommerceSearchContent = typeof CommerceSearchContentSchema.Type;

/**
 * Safe zero is ready with no hits; it asserts neither owner completeness nor Product ineligibility.
 * Products cannot be disabled in Full Search. There is deliberately no public partial, omitted
 * count, degraded flag, raw index total or per-group outage fallback without a D24 contract.
 */
export const CommerceSearchResultsSchema = Schema.Struct({
  categories: CommerceSearchCategoriesSchema,
  content: CommerceSearchContentSchema,
  products: CommerceSearchProductsSchema,
  state: Schema.Literal('results'),
});
export type CommerceSearchResults = typeof CommerceSearchResultsSchema.Type;

export const CommerceSearchOutcomeSchema = Schema.Union([
  CommerceSearchResultsSchema,
  Schema.Struct({ state: Schema.Literal('empty_query') }),
  Schema.Struct({
    code: CommerceSearchInvalid.fields.code,
    reason: CommerceSearchInvalid.fields.reason,
    state: Schema.Literal('invalid'),
  }),
  Schema.Struct({
    code: CommerceSearchUnavailable.fields.code,
    retryable: CommerceSearchUnavailable.fields.retryable,
    state: Schema.Literal('unavailable'),
  }),
]);
export type CommerceSearchOutcome = typeof CommerceSearchOutcomeSchema.Type;

/** Native strict boundary decoder: installed Effect does not enforce parseOptions annotations. */
export const decodeCommerceSearchOutcome = Schema.decodeUnknownEffect(CommerceSearchOutcomeSchema, {
  onExcessProperty: 'error',
});
