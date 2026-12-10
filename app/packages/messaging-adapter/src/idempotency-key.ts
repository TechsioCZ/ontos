import type { CallAuthorization, ProviderBinding } from '@app/communications-contracts/prepared-submission';

/**
 * The idempotency key of one attempt at the provider (#1643). It names the attempt and the environment its binding
 * records (GOLD F2): an attempt id is derived from the Tenant's own facts, so two deployments that share a provider account
 * and hold the same facts (a staging copy of production, a re-seeded environment) would otherwise send the same key, and
 * Resend would answer the second with the first one's acceptance. It is made of the attempt alone and never changes when
 * a credential of the account is rotated; it is a protection at the provider, never an authority to call.
 */
export const idempotencyKeyOf = (
  environment: ProviderBinding['environment'],
  attemptId: CallAuthorization['attemptId'],
): string => `ontos-${environment}-attempt-${attemptId}`;
