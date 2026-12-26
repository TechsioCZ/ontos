import { Effect, Schema } from 'effect';
import { defineMicroverticalPolicy, denyPolicy } from '@app/core-runtime';
import { SweepInactiveCartsPayloadSchema } from '../../shared/actions/sweep-inactive-carts.ts';

const sweepKey = 'commerce.cart.sweep-inactive-carts';

/**
 * The sweep names no Cart: it acts on the trusted Tenant's selected Legal Entity by time alone. Which Carts it closes is
 * decided by the owner service from stored state, never by a caller's claim.
 */
export const sweepInactiveCartsAuthorityPolicy = defineMicroverticalPolicy<unknown, 'commerce.cart'>({
  evaluate: ({ action, payload }) =>
    action.actionKey === sweepKey && Schema.is(SweepInactiveCartsPayloadSchema)(payload)
      ? Effect.void
      : Effect.fail(denyPolicy('cart_target_denied', 'The inactivity sweep takes only its own bounded batch size')),
  owningModuleKey: 'commerce.cart',
  policyKey: 'commerce.cart.sweep-inactive-carts-authority.v1',
});
