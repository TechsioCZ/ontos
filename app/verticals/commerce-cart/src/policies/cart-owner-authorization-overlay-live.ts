import { OwnerAuthorizationOverlay } from '@app/core-runtime';
import { Layer } from 'effect';

import { cartOwnerAuthorizationOverlay } from './cart-draft-authority.policy.ts';

/**
 * The Cart owner rule as Core's overlay service. Kept apart from the policies, which every Action registration imports:
 * the Outbox Worker bundle resolves `@app/core-runtime` to Core's focused worker entrypoint, which does not export the
 * overlay service, so a registration that carried this value could not be bundled for the Cart's worker host.
 */
export const CartOwnerAuthorizationOverlayLive = Layer.succeed(
  OwnerAuthorizationOverlay,
  cartOwnerAuthorizationOverlay,
);
