import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import { Effect } from 'effect';

/**
 * The SHA-256 of one short identity text, as lower-case hex. A plan names some seventeen of them for a product with four
 * prices, and for a text this short the promise, timer and thread hop of WebCrypto cost far more than the hash itself.
 */
export const identityDigest = (text: string): Effect.Effect<string> =>
  Effect.sync(() => bytesToHex(sha256(utf8ToBytes(text))));

/** A UUID whose version and variant bits are fixed, so a digest is a stable identifier. */
export const uuidFromDigest = (digest: string): string =>
  `${digest.slice(0, 8)}-${digest.slice(8, 12)}-5${digest.slice(13, 16)}-${'89ab'.charAt(Number.parseInt(digest.charAt(16), 16) % 4)}${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
