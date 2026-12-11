import { Schema } from 'effect';

/** Transport authority is redacted in memory and encoded only by the generated HTTP client. */
export const SearchInvocationHeadersSchema = Schema.Struct({
  authorization: Schema.RedactedFromValue(Schema.String.check(Schema.isMinLength(1))),
  'x-correlation-id': Schema.String.check(Schema.isMinLength(1)),
  'x-ontos-composition-revision': Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
});

/** Existing browser clients carry these same headers through their governed transport. */
export const SearchTransportHeadersSchema = Schema.Struct({
  authorization: Schema.optionalKey(SearchInvocationHeadersSchema.fields.authorization),
  'x-correlation-id': Schema.optionalKey(SearchInvocationHeadersSchema.fields['x-correlation-id']),
  'x-ontos-composition-revision': Schema.optionalKey(
    SearchInvocationHeadersSchema.fields['x-ontos-composition-revision'],
  ),
});
