import { decodeOwnerAuthorizationOutcome, failClosedOwnerAuthorizationOverlay } from '@app/core-runtime';
import type { OwnerAuthorizationInput, OwnerAuthorizationOverlayService } from '@app/core-runtime';
import { Effect } from 'effect';

export const requiresPurchaseRecovery = (input: OwnerAuthorizationInput) =>
  input.ownerFacts?.['purchasePath'] === 'direct';

/**
 * A replay of a service invocation carries no fresh proof of the customer's submission.
 * Withhold its cached receipt. The Gate can recover through the exact, scoped outcome read.
 */
export const orderAuthorizationOverlay: OwnerAuthorizationOverlayService = {
  authorize: failClosedOwnerAuthorizationOverlay.authorize,
  authorizeReplay: (transaction, input) =>
    requiresPurchaseRecovery(input)
      ? Effect.succeed('denied')
      : failClosedOwnerAuthorizationOverlay
          .authorize(transaction, input)
          .pipe(Effect.map((answer) => decodeOwnerAuthorizationOutcome(answer).decision)),
};
