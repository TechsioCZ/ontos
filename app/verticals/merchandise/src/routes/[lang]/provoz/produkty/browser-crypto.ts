import { SecureRandom } from 'effect/crypto';

// Browser randomness is a bounded native adapter over the page's secure random source.
const browserRandom = SecureRandom.make((size) => globalThis.crypto.getRandomValues(new Uint8Array(size)));

/** A fresh UUID v4 from the browser's secure random source. */
export const newUuid = browserRandom.uuidV4();
