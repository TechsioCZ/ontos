import { Schema } from 'effect';

/** The identity of the rules `normalizeRequestHost` and `normalizeRequestPath` spell an address by. */
export const NormalizerVersionSchema = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));
export type NormalizerVersion = typeof NormalizerVersionSchema.Type;

/**
 * The normalizer this build runs. Raise it with every change of what `normalizeRequestHost` or `normalizeRequestPath`
 * answers for any input: a profile that names another version is another profile, and the stored addresses are
 * checked against the new rules before it becomes current. `address-normalize.test.ts` pins the answers of this one.
 */
export const NORMALIZER_VERSION: NormalizerVersion = 2;
