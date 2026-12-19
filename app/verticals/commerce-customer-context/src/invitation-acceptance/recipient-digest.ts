import { Effect, Redacted } from 'effect';
import type { PlatformError } from 'effect';

import { CounterpartyAccessUnavailable } from '../../shared/domain/counterparty-access-unavailable.ts';
import { normalizeCommercePortalAuthEmail } from '../portal-auth/email-normalization.ts';
import type { CommerceAuthSha256 } from '../portal-auth/sha256.ts';

/**
 * The address an invitation proof was released to, as the owner keeps it (product owner, 8 December 2026): a digest of
 * the normalised address keyed by the raw proof. The release computes it from the address Party Registry answered for the
 * exact Contact Point revision; an acceptance computes it from the signed-in customer's own verified address and the
 * secret the customer presents. Nobody without the secret can test an address against it, and no address is ever kept.
 * Both sides normalise as every Commerce portal path does (trimmed, lower case).
 */
const RECIPIENT_DIGEST_PURPOSE = 'commerce.customer-context.invitation-recipient.v1';

const hex = (bytes: Uint8Array): string => Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');

// the failure can carry what was hashed, so it is kept only as a cause that no record or answer enumerates
const unavailable = (failure: PlatformError.PlatformError) =>
  Object.defineProperty(
    new CounterpartyAccessUnavailable({
      code: 'counterparty_access_unavailable',
      reason: 'The invitation recipient cannot be compared',
    }),
    'cause',
    { enumerable: false, value: failure },
  );

export const invitationRecipientDigest = (
  digest: CommerceAuthSha256['Service'],
  proof: Redacted.Redacted,
  address: Redacted.Redacted,
): Effect.Effect<string, CounterpartyAccessUnavailable> =>
  digest
    .hash(
      [
        RECIPIENT_DIGEST_PURPOSE,
        Redacted.value(proof),
        address.pipe(Redacted.value, normalizeCommercePortalAuthEmail),
      ].join('\u0000'),
    )
    .pipe(Effect.mapError(unavailable), Effect.map(hex));

/** The digest the owner stores for a proof's secret: SHA-256 of the raw value, as the redemption compares it. */
export const invitationSecretDigest = (
  digest: CommerceAuthSha256['Service'],
  proof: Redacted.Redacted,
): Effect.Effect<string, CounterpartyAccessUnavailable> =>
  digest.hash(Redacted.value(proof)).pipe(Effect.mapError(unavailable), Effect.map(hex));
