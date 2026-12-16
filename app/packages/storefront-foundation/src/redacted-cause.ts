import { Redacted, Schema, SchemaTransformation } from 'effect';

const withheld = '<redacted>';

/**
 * The cause of a failure, which may carry a credential or a request. It is held redacted, and an encoded failure
 * states only that it was withheld: decoding one never recovers it.
 */
export const RedactedCauseSchema = Schema.Literal(withheld).pipe(
  Schema.decodeTo(
    Schema.Redacted(Schema.Unknown),
    SchemaTransformation.transform({
      decode: (stated) => Redacted.make<unknown>(stated),
      encode: () => withheld,
    }),
  ),
);
