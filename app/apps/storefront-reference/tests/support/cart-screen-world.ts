import { Effect, Layer, ManagedRuntime } from 'effect';

import { CartPort, missingCartPort } from '../../src/cart/cart-model.ts';
import type {
  CartAcknowledged,
  CartAnswer,
  CartFailure,
  CheckoutEntryAnswer,
  RepeatOrderAnswer,
  TransferAnswer,
} from '../../src/cart/cart-model.ts';
import type { CartRuntime } from '../../src/cart/cart-runtime.ts';

export const czk = (amount: string) => ({ amount, currencyCode: 'CZK' });

type Answer = CartAnswer | CartFailure;

/** What a scripted port answers a call with: the answer is a Cart, or the failure of the owner. */
const outcomeOf = (value: Answer) => ('kind' in value ? Effect.succeed(value) : Effect.fail(value));

/** What a scripted port is told to answer: by the number of the call of its kind, one after the other. */
export interface PortScript {
  /** The answer of the call of the first add, by its number. */
  readonly add?: (call: number) => CartAcknowledged | CartFailure;
  readonly checkout?: Effect.Effect<CheckoutEntryAnswer, CartFailure>;
  readonly open?: (call: number) => Answer;
  /** What a repeat of an Order answers; absent, the port of a deployment that publishes none. */
  readonly repeat?: Effect.Effect<RepeatOrderAnswer, CartFailure>;
  /** The answer of the call of the transfer, by its number; a port that is told none publishes no transfer. */
  readonly transfer?: (call: number) => TransferAnswer | CartFailure;
  readonly write?: (call: number) => Answer;
}

/**
 * A port that answers from a script and records every call it was made, so a test asserts what the page really asked.
 * Anything it is not told to answer is the port of a deployment that publishes no Cart operation.
 */
export const scriptedPort = (script: PortScript = {}) => {
  const calls: unknown[][] = [];
  const counts = { add: 0, open: 0, transfer: 0, write: 0 };
  const opened = () => {
    counts.open += 1;
    return outcomeOf(
      script.open?.(counts.open) ?? {
        freshness: 'VERIFIED',
        kind: 'CART',
        view: { blockers: [], lines: [], revision: '1' },
      },
    );
  };
  const written = () => {
    counts.write += 1;
    return script.write?.(counts.write);
  };
  const port: (typeof CartPort)['Service'] = {
    ...missingCartPort,
    add: (addition) => {
      calls.push(['add', addition.variantId, addition.amount, addition.operationKey]);
      counts.add += 1;
      const answer = script.add?.(counts.add);
      if (answer === undefined) {
        return missingCartPort.add(addition);
      }
      return 'outcome' in answer ? Effect.succeed(answer) : Effect.fail(answer);
    },
    changeQuantity: (change) => {
      calls.push(['change', change.lineId, change.quantity, change.ifRevision, change.operationKey]);
      return outcomeOf(written() ?? { kind: 'NO_CART' });
    },
    checkoutEntry: () => script.checkout ?? Effect.succeed({ entry: 'ALLOWED' }),
    confirmPrice: (confirmation) => {
      calls.push(['confirm', confirmation.proposed.amount, confirmation.ifRevision, confirmation.operationKey]);
      return outcomeOf(written() ?? { kind: 'NO_CART' });
    },
    open: () => {
      calls.push(['open']);
      return opened();
    },
    removeLine: (removal) => {
      calls.push(['remove', removal.lineId, removal.ifRevision, removal.operationKey]);
      return outcomeOf(written() ?? { kind: 'NO_CART' });
    },
    repeatOrder: (request) => {
      calls.push(['repeat', request.orderId, request.replaceCurrent, request.operationKey]);
      return script.repeat ?? missingCartPort.repeatOrder(request);
    },
    reverify: (ifRevision) => {
      calls.push(['reverify', ifRevision]);
      return opened();
    },
    setChoice: (change) => {
      calls.push(['choice', change.choice.kind, change.ifRevision]);
      if (change.choice.kind === 'ENTER_VOUCHER_CODE') {
        calls.push(['code', change.choice.target.kind, change.choice.voucherCode]);
      }
      return outcomeOf(written() ?? { kind: 'NO_CART' });
    },
    subjects: () => Effect.succeed([{ id: 'profile-b', kind: 'RETAIL_PROFILE' }]),
    transfer: (decision) => {
      calls.push(['transfer', decision.choice ?? 'FIRST', decision.operationKey]);
      counts.transfer += 1;
      const answer = script.transfer?.(counts.transfer);
      if (answer === undefined) {
        return missingCartPort.transfer(decision);
      }
      return 'outcome' in answer ? Effect.succeed(answer) : Effect.fail(answer);
    },
  };
  const runtime: CartRuntime = ManagedRuntime.make(Layer.succeed(CartPort, port));
  return { calls, runtime };
};
