/**
 * The Cart state one candidate verification judges against (E29 AD-1): the held, unexpired Cart of the claimed scope and
 * the price terms its customer last accepted. Read in one short transaction before any owner is asked, because no call
 * runs while a transaction is open. A verification never writes and never moves the inactivity clock.
 */
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import type { CartScope } from '@app/commerce-cart-contracts/domain/cart-scope';
import { CheckoutReviewSchema } from '@app/commerce-cart-contracts/domain/checkout';
import { and, eq } from 'drizzle-orm';
import { Effect, Option, Schema } from 'effect';
import { cartCheckoutReviews } from '../database/schema.ts';
import type { CandidateState } from './cart-candidate-verification.service.ts';
import { cartLifecycleService } from './cart-lifecycle.service.ts';
import { cartPopulationService } from './cart-population.service.ts';

export const cartCandidateStateService = Effect.fn('cartCandidateState.for')(function* makeCandidateState(
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
) {
  const { lifecycle, population } = yield* Effect.all(
    { lifecycle: cartLifecycleService({ scope, transaction }), population: cartPopulationService(transaction, scope) },
    { concurrency: 2 },
  );
  const stateOf = Effect.fn('cartCandidateState.stateOf')(function* readState(
    cartScope: CartScope,
    readChoices?: 'SAVED',
  ) {
    const open = yield* lifecycle.readUnexpired(cartScope);
    if (Option.isNone(open)) {
      return {} satisfies CandidateState;
    }
    const held = open.value;
    const baseline = Option.getOrUndefined(yield* population.latestPriceTerms(held.cartRef.resourceId));
    const state: CandidateState = baseline === undefined ? { held } : { baseline, held };
    if (readChoices !== 'SAVED') {
      return state;
    }
    const [saved] = yield* transaction
      .select({ review: cartCheckoutReviews.review })
      .from(cartCheckoutReviews)
      .where(
        and(
          eq(cartCheckoutReviews.tenantId, cartScope.tenantId),
          eq(cartCheckoutReviews.legalEntityId, cartScope.sellingLegalEntityId),
          eq(cartCheckoutReviews.cartId, held.cartRef.resourceId),
        ),
      )
      .limit(1);
    if (saved === undefined) {
      return state;
    }
    const { choices } = yield* Schema.decodeUnknownEffect(CheckoutReviewSchema)(saved.review);
    return { ...state, checkoutChoices: choices };
  });
  return { stateOf };
});
