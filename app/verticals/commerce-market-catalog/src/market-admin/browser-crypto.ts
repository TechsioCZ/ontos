import { SecureRandom } from 'effect/crypto';

// Browser randomness is a bounded native adapter: Web Crypto's secure source behind Effect's SecureRandom.
const browserSecureRandom = SecureRandom.make((size) => globalThis.crypto.getRandomValues(new Uint8Array(size)));

/** A fresh random UUID: new Market and association identities, idempotency keys and request correlations. */
export const newUuid = browserSecureRandom.uuidV4();
