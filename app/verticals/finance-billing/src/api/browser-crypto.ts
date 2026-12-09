import { SecureRandom } from 'effect/crypto';

// Browser randomness is the platform WebCrypto source; SecureRandom derives every identifier from it.
export const browserCrypto = SecureRandom.make((size) => globalThis.crypto.getRandomValues(new Uint8Array(size)));
