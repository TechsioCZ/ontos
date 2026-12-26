import { Effect } from 'effect';
import { SecureRandom } from 'effect/crypto';

const hexOf = (bytes: Uint8Array): string => Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');

/**
 * The key of one decision of the customer (the `Idempotency-Key` of ADR-0041): random, made once when they decide, and sent
 * again unchanged by every repeat of that same decision, so an answer that was lost is never applied twice.
 */
export const newOperationKey = SecureRandom.SecureRandom.pipe(
  Effect.flatMap((random) => random.randomBytes(16)),
  Effect.map(hexOf),
);
