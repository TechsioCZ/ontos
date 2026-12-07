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

/**
 * The account row as the arbiter of verification sends (#1616). The one automatic send of an enrollment is claimed here
 * before it happens, so two passes can never both send it.
 */
export interface VerificationSendStoreService {
  readonly accountByAddress: (input: {
    readonly email: string;
  }) => Effect.Effect<Option.Option<VerificationAccount>, VerificationSendStoreUnavailable>;
  /**
   * Takes the automatic send of the account in one conditional write; `false` when it is already taken.
   * `onlyWhenNothingSubmitted` also requires the recorded zero of the direct route.
   */
  readonly claim: (input: {
    readonly onlyWhenNothingSubmitted: boolean;
    readonly providerSubjectId: string;
  }) => Effect.Effect<boolean, VerificationSendStoreUnavailable>;
  /** Gives a claim back after a send that submitted nothing; with the same condition as the claim. */
  readonly releaseClaim: (input: {
    readonly onlyWhenNothingSubmitted: boolean;
    readonly providerSubjectId: string;
  }) => Effect.Effect<void, VerificationSendStoreUnavailable>;
}

export class CommercePortalAuthVerificationSendStore extends Context.Service<
  CommercePortalAuthVerificationSendStore,
  VerificationSendStoreService
>()(
  '@app/commerce-customer-context/portal-auth/communications/verification-send-store/CommercePortalAuthVerificationSendStore',
) {}
