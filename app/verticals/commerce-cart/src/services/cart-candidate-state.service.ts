/**
 * The Cart state one candidate verification judges against (E29 AD-1): the held, unexpired Cart of the claimed scope and
 * the price terms its customer last accepted. Read in one short transaction before any owner is asked, because no call
 * runs while a transaction is open. A verification never writes and never moves the inactivity clock.
 */
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import type { CartScope } from '@app/commerce-cart-contracts/domain/cart-scope';
import { Effect, Option } from 'effect';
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
  const stateOf = Effect.fn('cartCandidateState.stateOf')(function* readState(cartScope: CartScope) {
    const open = yield* lifecycle.readUnexpired(cartScope);
    if (Option.isNone(open)) {
      return {} satisfies CandidateState;
    }
    const held = open.value;
    const baseline = Option.getOrUndefined(yield* population.latestPriceTerms(held.cartRef.resourceId));
    return baseline === undefined ? ({ held } satisfies CandidateState) : ({ baseline, held } satisfies CandidateState);
  });
  return { stateOf };
});
