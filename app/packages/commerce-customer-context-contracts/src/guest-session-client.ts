import { makeGovernedEffectBffClient } from '@app/shared-contracts/client-runtime';
import type { Redacted } from 'effect';

import { GuestSessionActionViewApi } from './guest-session.ts';

export interface GuestSessionClientRequest {
  readonly baseUrl: URL;
  readonly compositionRevision: string;
  readonly credential: Redacted.Redacted;
  readonly requestCorrelation: string;
}

/** One owner attempt with its own credential; the Action carries the caller's idempotency key unchanged. */
export const guestSessionActionClient = (
  { baseUrl, compositionRevision, credential, requestCorrelation }: GuestSessionClientRequest,
  idempotencyKey: string,
) =>
  makeGovernedEffectBffClient(
    {
      api: GuestSessionActionViewApi,
      credential,
      defaultApiPrefix: '/commerce-customer-context-api',
      idempotencyKey,
      requestCorrelation,
    },
    { baseUrl, compositionRevision },
  );
