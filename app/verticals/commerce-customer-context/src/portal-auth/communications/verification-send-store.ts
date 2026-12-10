import { Context } from 'effect';
import type { Effect, Option } from 'effect';

import type { PortalAuthEmailRoute } from './email-route.ts';
import type { VerificationSendStoreUnavailable } from './verification-send-store-unavailable.ts';

/** What a user's own request for a new verification e-mail needs of the account behind an address. */
export interface VerificationAccount {
  readonly emailVerified: boolean;
  /** Present for an account an enrollment operation created. */
  readonly enrollmentOwnerInvocationId: Option.Option<string>;
  readonly pinnedRoute: Option.Option<PortalAuthEmailRoute>;
}

/** What a user's own request for a new verification e-mail reads of the account behind an address (#1616). */
export interface VerificationSendStoreService {
  readonly accountByAddress: (input: {
    readonly email: string;
  }) => Effect.Effect<Option.Option<VerificationAccount>, VerificationSendStoreUnavailable>;
}

export class CommercePortalAuthVerificationSendStore extends Context.Service<
  CommercePortalAuthVerificationSendStore,
  VerificationSendStoreService
>()(
  '@app/commerce-customer-context/portal-auth/communications/verification-send-store/CommercePortalAuthVerificationSendStore',
) {}
