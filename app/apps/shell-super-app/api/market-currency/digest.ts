import { Effect, Redacted, Schema } from 'effect';
import { WebCrypto } from 'effect/crypto';
import { Hex } from 'effect/encoding';

class CurrencyDigestFailed extends Schema.TaggedError<CurrencyDigestFailed>()('CurrencyDigestFailed', {
  cause: Schema.Redacted(Schema.Defect()),
}) {}
const encodeKey = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.Json)));
export const digest = Effect.fn('Currency.digest')(function* digest(parts: readonly Schema.Json[]) {
  const json = yield* encodeKey(parts);
  const crypto = yield* WebCrypto.WebCrypto;
  const bytes = yield* Effect.tryPromise({
    catch: (cause) => new CurrencyDigestFailed({ cause: Redacted.make(cause) }),
    try: crypto.subtle.digest.bind(crypto.subtle, 'SHA-256', new TextEncoder().encode(json)),
  }).pipe(Effect.timeout('5 seconds'));
  return Hex.encode(new Uint8Array(bytes));
});
