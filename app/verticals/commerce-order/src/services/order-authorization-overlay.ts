import { failClosedOwnerAuthorizationOverlay } from '@app/core-runtime';
import type { OwnerAuthorizationOverlayService } from '@app/core-runtime';
import { Effect } from 'effect';

/**
 * A replay of a service invocation carries no fresh proof of the customer's submission.
 * Withhold its cached receipt. The Gate can recover through the exact, scoped outcome read.
 */
export const orderAuthorizationOverlay: OwnerAuthorizationOverlayService = {
  authorize: failClosedOwnerAuthorizationOverlay.authorize,
  authorizeReplay: (transaction, input) =>
    input.ownerFacts?.['purchasePath'] === 'direct'
      ? Effect.succeed('denied')
      : failClosedOwnerAuthorizationOverlay.authorize(transaction, input),
};
