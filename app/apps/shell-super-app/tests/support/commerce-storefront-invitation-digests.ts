import { createHash } from 'node:crypto';

/**
 * The two digests an invitation proof stores, computed here from the documented derivation and not by the owner's own
 * functions: the composed acceptance proof seeds rows with them, so a drift in the owner's derivation fails the proof
 * instead of silently following it. The derivation is the product owner's of 8 December 2026: the secret digest is the
 * SHA-256 of the raw secret; the recipient digest is the SHA-256 of the purpose, the raw secret and the trimmed, lower
 * case address, joined by NUL.
 */
const RECIPIENT_DIGEST_PURPOSE = 'commerce.customer-context.invitation-recipient.v1';

const sha256Hex = (value: string): string => createHash('sha256').update(value).digest('hex');

export const invitationSecretDigestOf = (secret: string): string => sha256Hex(secret);

export const invitationRecipientDigestOf = (secret: string, address: string): string =>
  sha256Hex([RECIPIENT_DIGEST_PURPOSE, secret, address.trim().toLowerCase()].join('\u0000'));
