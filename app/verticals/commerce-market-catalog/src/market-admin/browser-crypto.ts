import { Effect, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';

// Browser randomness is a bounded native adapter: Web Crypto's secure source behind Effect's SecureRandom.
const browserSecureRandom = SecureRandom.make((size) => globalThis.crypto.getRandomValues(new Uint8Array(size)));

/** A fresh random UUID: new Market and association identities, idempotency keys and request correlations. */
export const newUuid = browserSecureRandom.uuidV4();

/** Only the digest goes to the Action, its audit trail and the stored storefront settings. */
export const newFeedLink = Effect.gen(function* newFeedLink() {
  const token = yield* newUuid;
  const bytes = new TextEncoder().encode(token);
  const digest = yield* Effect.tryPromise(
    globalThis.crypto.subtle.digest.bind(globalThis.crypto.subtle, 'SHA-256', bytes),
  ).pipe(Effect.timeout('5 seconds'));
  const tokenDigest = yield* Schema.encodeEffect(Schema.Uint8ArrayFromHex)(new Uint8Array(digest));
  return { token, tokenDigest };
});
