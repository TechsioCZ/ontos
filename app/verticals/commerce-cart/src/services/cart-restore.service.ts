/**
 * Getting a Cart back (E29 #1977): the customer proves the access again, the Cart reads what it holds for exactly that
 * scope, and the four facts (access, inactivity, Core, content) stay apart. It reads only: it writes no revision, never
 * moves the inactivity clock and never reopens a CLOSED Cart.
 */
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { CartChangeRejected } from '@app/commerce-cart-contracts/domain/cart-evaluation';
import type { CartCurrentRead } from '@app/commerce-cart-contracts/domain/cart-evaluation';
import type { CartRestorationAccess } from '@app/commerce-cart-contracts/domain/cart-lifecycle';
import type { CartRef } from '@app/commerce-cart-contracts/resources/cart';
import type { CartScope } from '@app/commerce-cart-contracts/domain/cart-scope';
import { Effect } from 'effect';
import type { CartCustomerChangeService } from './cart-customer-change.service.ts';
import { cartLifecycleService } from './cart-lifecycle.service.ts';

export interface CartRestoreRequest {
  readonly candidateReceipt?: string | undefined;
  readonly cartRef?: CartRef | undefined;
  readonly compositionRevision: string;
  readonly contextRef: string;
  readonly scope: CartScope;
}

/** What the proof of the customer says: the Cart view, or why there is none. */
type Proven =
  | { readonly verdict: 'CURRENT'; readonly view: CartCurrentRead }
  | { readonly verdict: 'DENIED' | 'UNVERIFIABLE' };

const guestContinuity = { CURRENT: 'VALID', DENIED: 'REVOKED', UNVERIFIABLE: 'UNVERIFIABLE' } as const;

/** What the customer's proof of the purchase-purpose context says about the access, in the vocabulary of restoration. */
const accessOf = (scope: CartScope, verdict: Proven['verdict']): CartRestorationAccess => {
  if (scope.holder.kind === 'GUEST') {
    return { continuity: guestContinuity[verdict], kind: 'GUEST' };
  }
  if (verdict === 'CURRENT') {
    return { grant: 'GRANTED', kind: 'PROTECTED', session: 'VALID' };
  }
  return verdict === 'DENIED'
    ? { grant: 'REVOKED', kind: 'PROTECTED', session: 'INVALID' }
    : { grant: 'UNVERIFIABLE', kind: 'PROTECTED', session: 'UNVERIFIABLE' };
};

/** A refused or unavailable proof is a verdict of restoration; any other failure of the read stays a failure. */
const provenFrom = (failed: CartChangeRejected): Effect.Effect<Proven, CartChangeRejected> => {
  if (failed.code === 'cart_authority_denied') {
    return Effect.succeed({ verdict: 'DENIED' });
  }
  return failed.code === 'cart_authority_unavailable'
    ? Effect.succeed({ verdict: 'UNVERIFIABLE' })
    : Effect.fail(failed);
};

export const cartRestoreService = Effect.fn('cartRestore.make')(function* makeCartRestoreService(input: {
  readonly read: CartCustomerChangeService['read'];
  readonly scope: OperationalScope;
  readonly transaction: ScopedTransactionExecutor;
}) {
  const { read, scope, transaction } = input;
  const lifecycle = yield* cartLifecycleService({ scope, transaction });

  const restore = Effect.fn('cartRestore.restore')(function* restoreCart(request: CartRestoreRequest) {
    const readRequest =
      request.candidateReceipt === undefined
        ? { contextRef: request.contextRef, scope: request.scope }
        : { candidateReceipt: request.candidateReceipt, contextRef: request.contextRef, scope: request.scope };
    // The customer's own proof comes first: nothing about the Cart is read for an asker whose access is not proven.
    const proven: Proven = yield* read(readRequest, request.compositionRevision).pipe(
      Effect.map((view): Proven => ({ verdict: 'CURRENT', view })),
      Effect.catchTag('CartChangeRejected', provenFrom),
    );
    const restored = yield* lifecycle
      .restore({
        access: accessOf(request.scope, proven.verdict),
        cartRef: request.cartRef,
        core: 'AVAILABLE',
        scope: request.scope,
      })
      .pipe(
        Effect.mapError((cause) =>
          Object.defineProperty(
            new CartChangeRejected({
              code: 'cart_population_unavailable',
              reason: 'The Cart could not be read',
              verdicts: [],
            }),
            'cause',
            { value: cause },
          ),
        ),
      );
    const { restoration } = restored;
    if (restoration.outcome === 'RESTORED' && proven.verdict === 'CURRENT') {
      return { cart: proven.view, outcome: 'RESTORED' } as const;
    }
    return restoration.outcome === 'RESTORED'
      ? ({ outcome: 'UNVERIFIABLE', reason: 'AUTHORITY_UNAVAILABLE' } as const)
      : restoration;
  });

  return { restore };
});
