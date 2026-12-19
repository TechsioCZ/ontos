import { StorefrontFullSearchRequestSchema } from '@app/commerce-search-contracts/domain/storefront-search';
import { Schema } from 'effect';

export const textPurposeMatches = Schema.makeFilter(
  ({ purpose, query }: { purpose: string; query: string }) => (purpose === 'empty_query') === (query.trim() === ''),
);

export const InitialFullSearchIntentSchema = StorefrontFullSearchRequestSchema.mapFields(
  ({ languageTag, pageSize, query }) => ({
    kind: Schema.Literal('full_search'),
    languageTag,
    pageSize,
    purpose: Schema.Literals(['text', 'empty_query']),
    query,
  }),
).check(textPurposeMatches);

export const FullSearchIntentSchema = Schema.Struct({
  ...InitialFullSearchIntentSchema.fields,
  cursor: StorefrontFullSearchRequestSchema.fields.cursor,
  stock: StorefrontFullSearchRequestSchema.fields.stock,
}).check(textPurposeMatches);
