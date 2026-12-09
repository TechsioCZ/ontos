import { Effect } from 'effect';
import { SecureRandom } from 'effect/crypto';

// Browser randomness is a bounded native adapter: Web Crypto's secure source behind Effect's SecureRandom.
const browserSecureRandom = SecureRandom.make((size) => globalThis.crypto.getRandomValues(new Uint8Array(size)));

/** A fresh correlation for one governed read. */
export const requestId = browserSecureRandom.uuidV4().pipe(Effect.map((id) => `catalog:${id}`));
