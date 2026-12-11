import { CoreSearchDecimalSchema, canonicalCoreSearchDecimal } from '@app/core-runtime/search/structured/contracts';
import { Effect, Schema } from 'effect';

import { FacetDecimalSchema } from '@app/commerce-search-contracts/domain/facets';

export class FacetDecimalInvalid extends Schema.TaggedError<FacetDecimalInvalid>()('FacetDecimalInvalid', {
  code: Schema.Literal('facet_decimal_unrepresentable'),
}) {}

type UnparsedFacetDecimal = typeof Schema.Unknown.Type;
const invalid = () => new FacetDecimalInvalid({ code: 'facet_decimal_unrepresentable' });

/** Remove insignificant zeros before checking Core's bounds; never round an owner amount. */
export const toCoreDecimal = Effect.fn('CommerceSearch.toCoreDecimal')(function* toCoreDecimal(
  input: UnparsedFacetDecimal,
) {
  const value = yield* Schema.decodeUnknownEffect(FacetDecimalSchema)(input).pipe(
    Effect.catchTag('SchemaError', invalid),
  );
  return yield* Schema.decodeUnknownEffect(CoreSearchDecimalSchema)(canonicalCoreSearchDecimal(value)).pipe(
    Effect.catchTag('SchemaError', invalid),
  );
});
