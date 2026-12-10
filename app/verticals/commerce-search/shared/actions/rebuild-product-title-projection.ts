import { Schema } from 'effect';

// Catalog stores exact locale spellings. Do not normalize at the worker or projection boundary.
export const ProductTitleProjectionLanguageSchema = Schema.String.check(
  Schema.isMinLength(2),
  Schema.isMaxLength(64),
  Schema.makeFilter((tag) => {
    try {
      return Intl.getCanonicalLocales(tag)[0] === tag || 'Expected a canonical language tag';
    } catch {
      return 'Expected a canonical language tag';
    }
  }),
);

export const RebuildProductTitleProjectionPayloadSchema = Schema.Struct({
  languageTag: Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(2), Schema.isMaxLength(100)),
});
export type RebuildProductTitleProjectionPayload = typeof RebuildProductTitleProjectionPayloadSchema.Type;
export const ProductTitleRebuildRequestIdSchema = Schema.String.check(Schema.isUUID()).pipe(
  Schema.brand('ProductTitleRebuildRequestId'),
);
export const RebuildProductTitleProjectionResultSchema = Schema.Struct({
  requestId: ProductTitleRebuildRequestIdSchema,
  status: Schema.Literal('QUEUED'),
});
